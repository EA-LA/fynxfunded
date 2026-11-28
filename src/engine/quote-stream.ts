import type { Quote, QuoteBook } from "./types";
import { EngineError } from "./types";

/**
 * Live price stream for the terminal ("prices that tick").
 *
 * Without it the terminal sees new prices only when it reloads the account
 * (every 2 s). With it, the trading server pushes every new price of the
 * licensed feed to signed-in terminals as Server-Sent Events on
 * `GET /v1/quotes/stream`, a few times per second. Prices are the venue's own
 * (spread markup included), so what the trader sees is what orders fill at.
 *
 * Server side: `QuoteStreamHub` collects changed prices and sends them in small
 * batches (`batchMs`) to every open stream, with a keep-alive comment when
 * nothing changed, a cap on streams per user and overall, and a maximum
 * stream length (`maxStreamMs`) after which the stream ends with a "renew"
 * event so the terminal reconnects with a fresh sign-in token.
 * Client side: `SseParser`, `validStreamQuote` and `mergeQuotes`, used by
 * HttpGateway.streamQuotes and useEngine.
 *
 * Nothing here trades or changes an account; it only reads prices.
 */

export const QUOTE_STREAM_PATH = "/v1/quotes/stream";

export interface QuoteStreamOptions {
  /** How often changed prices are sent (ms, 50–5000; default 250). */
  batchMs?: number;
  /** Keep-alive comment when nothing was sent for this long (ms, 1000–60000; default 15000). */
  heartbeatMs?: number;
  /** A stream ends after this long and the terminal reconnects with a fresh token (ms, 30000–3600000; default 240000: under Cloud Run's 5-minute request limit). */
  maxStreamMs?: number;
  /** Open streams per signed-in user (1–20; default 3: a few browser tabs). */
  maxPerUser?: number;
  /** Open streams on this server (1–100000; default 2000). */
  maxStreams?: number;
}

export const DEFAULT_QUOTE_STREAM: Required<QuoteStreamOptions> = {
  batchMs: 250, heartbeatMs: 15_000, maxStreamMs: 240_000, maxPerUser: 3, maxStreams: 2000,
};

const RANGES: Record<keyof QuoteStreamOptions, [number, number]> = {
  batchMs: [50, 5000], heartbeatMs: [1000, 60_000], maxStreamMs: [30_000, 3_600_000], maxPerUser: [1, 20], maxStreams: [1, 100_000],
};

/** Fills in defaults and checks every value; throws `bad_settings` naming the wrong one. */
export function checkQuoteStreamOptions(o: QuoteStreamOptions = {}): Required<QuoteStreamOptions> {
  const out = { ...DEFAULT_QUOTE_STREAM };
  for (const key of Object.keys(RANGES) as (keyof QuoteStreamOptions)[]) {
    const v = o[key];
    if (v === undefined) continue;
    const [min, max] = RANGES[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new EngineError("bad_settings", `Quote stream ${key} must be a whole number from ${min} to ${max}.`);
    out[key] = v;
  }
  return out;
}

/** One Server-Sent Events frame. Data is JSON on a single line. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Where the hub writes one stream's frames (an HTTP response in the host). */
export interface StreamSink {
  write(frame: string): void;
  end(): void;
}

/** The part of LocalVenue the hub reads: the price book and new prices as they arrive. */
export interface QuoteSource {
  readonly quotes: QuoteBook;
  onQuote(listener: (q: Quote) => void): () => void;
}

export interface QuoteStreamHealth {
  open: number;
  users: number;
  /** Streams refused for being over a limit since start. */
  refused: number;
}

export type OpenStreamResult = { ok: true; close: () => void } | { ok: false; code: "too_many_streams"; message: string };

interface Stream {
  userId: string;
  symbols: Set<string> | null;
  sink: StreamSink;
  openedAt: number;
  lastSentAt: number;
  closed: boolean;
}

/** Symbols query: "EURUSD,GBPUSD" → known symbols only; empty/absent → every symbol. */
export function parseStreamSymbols(raw: string | undefined, known: Iterable<string>): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  const set = new Set(known);
  const list = [...new Set(raw.split(",").map(s => s.trim().toUpperCase()).filter(Boolean))];
  if (list.length > 200 || list.some(s => !/^[A-Z]{6}$/.test(s) || !set.has(s))) throw new EngineError("bad_request", "symbols must be a comma-separated list of pairs this server trades, e.g. EURUSD,GBPUSD.");
  return list;
}

export class QuoteStreamHub {
  readonly options: Required<QuoteStreamOptions>;
  private streams = new Set<Stream>();
  private changed = new Map<string, Quote>();
  private refused = 0;
  private offQuote: (() => void) | null = null;
  private stopTimer: (() => void) | null = null;

  /**
   * `schedule(fn, ms)` runs fn every ms and returns a stop function (default
   * setInterval). Pass `schedule: null` in tests and call `tick()` yourself.
   */
  constructor(private source: QuoteSource, options: QuoteStreamOptions = {}, private clock: () => number = Date.now,
    private schedule: ((fn: () => void, ms: number) => () => void) | null = (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); }) {
    this.options = checkQuoteStreamOptions(options);
  }

  /** Opens one stream: sends the current prices at once, then changes every `batchMs`. */
  open(userId: string, symbols: string[] | null, sink: StreamSink): OpenStreamResult {
    const mine = [...this.streams].filter(s => s.userId === userId).length;
    if (mine >= this.options.maxPerUser) {
      this.refused++;
      return { ok: false, code: "too_many_streams", message: `Live prices are already open in ${mine} windows. Close one and reload this page.` };
    }
    if (this.streams.size >= this.options.maxStreams) {
      this.refused++;
      return { ok: false, code: "too_many_streams", message: "The trading server is busy; prices refresh every few seconds instead. Reload later for live prices." };
    }
    const now = this.clock();
    const stream: Stream = { userId, symbols: symbols ? new Set(symbols) : null, sink, openedAt: now, lastSentAt: now, closed: false };
    this.streams.add(stream);
    this.ensureRunning();
    this.safeWrite(stream, `retry: 3000\n\n${sseFrame("quotes", this.pick(stream, Object.values(this.source.quotes)))}`);
    return { ok: true, close: () => this.drop(stream, false) };
  }

  /** Sends collected price changes, keep-alives, and ends streams that reached `maxStreamMs`. */
  tick() {
    const now = this.clock();
    const batch = [...this.changed.values()];
    this.changed.clear();
    for (const s of [...this.streams]) {
      if (now - s.openedAt >= this.options.maxStreamMs) {
        this.safeWrite(s, sseFrame("end", { reason: "renew" }));
        this.drop(s, true);
        continue;
      }
      const quotes = batch.length ? this.pick(s, batch) : [];
      if (quotes.length) { this.safeWrite(s, sseFrame("quotes", quotes)); s.lastSentAt = now; }
      else if (now - s.lastSentAt >= this.options.heartbeatMs) { this.safeWrite(s, ": keep-alive\n\n"); s.lastSentAt = now; }
    }
  }

  health(): QuoteStreamHealth {
    return { open: this.streams.size, users: new Set([...this.streams].map(s => s.userId)).size, refused: this.refused };
  }

  /** Ends every stream (server shutting down) with a "renew" event so terminals reconnect elsewhere. */
  stop() {
    for (const s of [...this.streams]) { this.safeWrite(s, sseFrame("end", { reason: "renew" })); this.drop(s, true); }
    this.halt();
  }

  private pick(s: Stream, quotes: (Quote | undefined)[]): Quote[] {
    return quotes.filter((q): q is Quote => !!q && (!s.symbols || s.symbols.has(q.symbol))).map(q => ({ symbol: q.symbol, bid: q.bid, ask: q.ask, time: q.time }));
  }

  private safeWrite(s: Stream, frame: string) {
    if (s.closed) return;
    try { s.sink.write(frame); } catch { this.drop(s, true); }
  }

  private drop(s: Stream, end: boolean) {
    if (s.closed) return;
    s.closed = true;
    this.streams.delete(s);
    if (end) { try { s.sink.end(); } catch { /* connection already gone */ } }
    if (!this.streams.size) this.halt();
  }

  private ensureRunning() {
    if (!this.offQuote) this.offQuote = this.source.onQuote(q => { this.changed.set(q.symbol, q); });
    if (!this.stopTimer && this.schedule) this.stopTimer = this.schedule(() => this.tick(), this.options.batchMs);
  }

  private halt() {
    this.offQuote?.(); this.offQuote = null;
    this.stopTimer?.(); this.stopTimer = null;
    this.changed.clear();
  }
}

/* ---------- client side (browser terminal) ---------- */

export interface SseMessage { event: string; data: string }

/** Turns arriving text (split anywhere) into complete Server-Sent Events messages. */
export class SseParser {
  private buffer = "";
  push(text: string): SseMessage[] {
    this.buffer += text.replace(/\r\n?/g, "\n");
    if (this.buffer.length > 1_000_000) { this.buffer = ""; throw new EngineError("bad_response", "The price stream sent a message that is too large."); }
    const out: SseMessage[] = [];
    let at: number;
    while ((at = this.buffer.indexOf("\n\n")) !== -1) {
      const block = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
    return out;
  }
}

/** A streamed price the terminal may show: a pair, positive bid and ask (ask not below bid) and a time. */
export function validStreamQuote(q: unknown): q is Quote {
  if (typeof q !== "object" || q === null) return false;
  const x = q as Record<string, unknown>;
  const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  return typeof x.symbol === "string" && /^[A-Z]{6}$/.test(x.symbol) && pos(x.bid) && pos(x.ask) && x.ask >= x.bid && pos(x.time);
}

/** The "quotes" event's data: the valid prices only (anything malformed is dropped, never shown). */
export function parseStreamQuotes(data: string): Quote[] {
  let raw: unknown;
  try { raw = JSON.parse(data); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  return raw.filter(validStreamQuote).map(q => ({ symbol: q.symbol, bid: q.bid, ask: q.ask, time: q.time }));
}

/** Prices from the account snapshot and the stream together: for each pair the newer price wins. */
export function mergeQuotes(base: QuoteBook | undefined, live: QuoteBook | undefined): QuoteBook {
  const out: QuoteBook = { ...(base ?? {}) };
  for (const [symbol, q] of Object.entries(live ?? {})) {
    if (!q) continue;
    const old = out[symbol];
    if (!old || q.time >= old.time) out[symbol] = q;
  }
  return out;
}
