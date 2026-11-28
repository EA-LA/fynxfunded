/// <reference types="node" />
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { createEngineServer } from "@/engine/server";
import { HttpGateway, LocalGatewayAdapter, type QuoteStreamState } from "@/engine/gateway";
import { createHttpHandler, type NodeLikeRequest } from "@/engine/http-adapter";
import { readEngineConfig } from "@/engine/config";
import { checkQuoteStreamOptions, mergeQuotes, parseStreamQuotes, parseStreamSymbols, QuoteStreamHub, SseParser, sseFrame, validStreamQuote, type QuoteSource } from "@/engine/quote-stream";
import { useEngine } from "@/trade-access/useEngine";
import { FOREX_PAIRS } from "@/trade-access/instruments";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const SITE = "https://www.fynxfunded.com";
const T0 = Date.parse("2026-11-04T10:00:00Z"); // Wednesday, market open
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 3, resetHourUtc: 22 };
const q = (symbol: string, bid: number, time = T0, spread = 0.0001): Quote => ({ symbol, bid, ask: +(bid + spread).toFixed(6), time });

/** A price source like LocalVenue: a book and listeners for new prices. */
function source() {
  const listeners = new Set<(q: Quote) => void>();
  const src: QuoteSource & { push(x: Quote): void; listening(): number } = {
    quotes: {},
    onQuote(l) { listeners.add(l); return () => listeners.delete(l); },
    push(x) { src.quotes[x.symbol] = x; listeners.forEach(l => l(x)); },
    listening: () => listeners.size,
  };
  return src;
}
const sink = () => { const frames: string[] = []; let ended = 0; return { frames, get ended() { return ended; }, write: (f: string) => { frames.push(f); }, end: () => { ended++; } }; };
const events = (frames: string[]) => new SseParser().push(frames.join(""));

describe("price stream hub (server)", () => {
  it("sends the current prices at once, then only the prices that changed, in batches", () => {
    let now = T0;
    const src = source();
    src.push(q("EURUSD", 1.08)); src.push(q("GBPUSD", 1.27));
    const hub = new QuoteStreamHub(src, {}, () => now, null);
    const s = sink();
    expect(hub.open("u1", null, s).ok).toBe(true);
    expect(s.frames[0].startsWith("retry: 3000\n\n")).toBe(true);
    expect(JSON.parse(events(s.frames)[0].data).map((x: Quote) => x.symbol)).toEqual(["EURUSD", "GBPUSD"]);

    src.push(q("EURUSD", 1.0801, T0 + 100)); src.push(q("EURUSD", 1.0802, T0 + 200));
    now += 250; hub.tick();
    const second = events(s.frames.slice(1));
    expect(second).toHaveLength(1);
    expect(JSON.parse(second[0].data)).toEqual([q("EURUSD", 1.0802, T0 + 200)]); // newest only, GBPUSD unchanged
    now += 250; hub.tick();
    expect(s.frames).toHaveLength(2); // nothing changed, nothing sent
  });

  it("sends only the pairs a stream asked for", () => {
    const src = source();
    const hub = new QuoteStreamHub(src, {}, () => T0, null);
    const s = sink();
    hub.open("u1", ["GBPUSD"], s);
    src.push(q("EURUSD", 1.08)); src.push(q("GBPUSD", 1.27));
    hub.tick();
    expect(JSON.parse(events(s.frames.slice(1))[0].data).map((x: Quote) => x.symbol)).toEqual(["GBPUSD"]);
  });

  it("keeps quiet connections alive and ends long streams with a renew event", () => {
    let now = T0;
    const src = source();
    const hub = new QuoteStreamHub(src, { heartbeatMs: 15_000, maxStreamMs: 60_000 }, () => now, null);
    const s = sink();
    hub.open("u1", null, s);
    now += 14_000; hub.tick(); expect(s.frames).toHaveLength(1);
    now += 1_000; hub.tick(); expect(s.frames[1]).toBe(": keep-alive\n\n");
    now += 45_000; hub.tick();
    expect(events(s.frames).at(-1)).toEqual({ event: "end", data: JSON.stringify({ reason: "renew" }) });
    expect(s.ended).toBe(1);
    expect(hub.health().open).toBe(0);
    expect(src.listening()).toBe(0); // no listener left on the venue
  });

  it("limits streams per user and in total, and counts refusals", () => {
    const hub = new QuoteStreamHub(source(), { maxPerUser: 2, maxStreams: 3 }, () => T0, null);
    expect(hub.open("u1", null, sink()).ok).toBe(true);
    expect(hub.open("u1", null, sink()).ok).toBe(true);
    const third = hub.open("u1", null, sink());
    expect(third).toMatchObject({ ok: false, code: "too_many_streams" });
    expect(hub.open("u2", null, sink()).ok).toBe(true);
    expect(hub.open("u3", null, sink())).toMatchObject({ ok: false, code: "too_many_streams" });
    expect(hub.health()).toEqual({ open: 3, users: 2, refused: 2 });
  });

  it("drops a stream whose connection fails, and close() stops it without ending twice", () => {
    const src = source();
    const hub = new QuoteStreamHub(src, {}, () => T0, null);
    const broken = { write: vi.fn(() => { throw new Error("socket closed"); }), end: vi.fn() };
    hub.open("u1", null, broken);
    expect(hub.health().open).toBe(0);
    const s = sink();
    const opened = hub.open("u2", null, s);
    if (!opened.ok) throw new Error("expected a stream");
    opened.close(); opened.close();
    expect(s.ended).toBe(0); // the visitor left: nothing more to write
    expect(hub.health().open).toBe(0);
    hub.stop();
  });

  it("checks its settings", () => {
    expect(checkQuoteStreamOptions()).toEqual({ batchMs: 250, heartbeatMs: 15_000, maxStreamMs: 240_000, maxPerUser: 3, maxStreams: 2000 });
    expect(() => checkQuoteStreamOptions({ batchMs: 10 })).toThrow(/batchMs/);
    expect(() => checkQuoteStreamOptions({ maxPerUser: 1.5 })).toThrow(/maxPerUser/);
  });

  it("reads the symbols list strictly", () => {
    const known = ["EURUSD", "GBPUSD"];
    expect(parseStreamSymbols(undefined, known)).toBeNull();
    expect(parseStreamSymbols(" ", known)).toBeNull();
    expect(parseStreamSymbols("eurusd, GBPUSD,EURUSD", known)).toEqual(["EURUSD", "GBPUSD"]);
    expect(() => parseStreamSymbols("XAUUSD", known)).toThrow(/symbols/);
    expect(() => parseStreamSymbols("EUR/USD", known)).toThrow(/symbols/);
  });
});

describe("price stream reading (terminal)", () => {
  it("parses events split anywhere, with comments and CRLF line ends", () => {
    const p = new SseParser();
    const text = `retry: 3000\r\n\r\n: keep-alive\n\n${sseFrame("quotes", [q("EURUSD", 1.08)])}${sseFrame("end", { reason: "renew" })}`;
    const out = [];
    for (let i = 0; i < text.length; i += 7) out.push(...p.push(text.slice(i, i + 7)));
    expect(out.map(m => m.event)).toEqual(["quotes", "end"]);
    expect(parseStreamQuotes(out[0].data)).toEqual([q("EURUSD", 1.08)]);
  });

  it("never shows a malformed price", () => {
    expect(validStreamQuote(q("EURUSD", 1.08))).toBe(true);
    expect(validStreamQuote({ symbol: "EURUSD", bid: 1.09, ask: 1.08, time: T0 })).toBe(false); // ask below bid
    expect(validStreamQuote({ symbol: "EURUSD", bid: Number.NaN, ask: 1.08, time: T0 })).toBe(false);
    expect(validStreamQuote({ symbol: "eurusd", bid: 1.08, ask: 1.0801, time: T0 })).toBe(false);
    expect(parseStreamQuotes(JSON.stringify([q("EURUSD", 1.08), { symbol: "GBPUSD", bid: -1, ask: 1, time: T0 }, { ...q("USDJPY", 150, T0, 0.01), extra: "x" }]))).toEqual([q("EURUSD", 1.08), q("USDJPY", 150, T0, 0.01)]);
    expect(parseStreamQuotes("not json")).toEqual([]);
    expect(parseStreamQuotes("{}")).toEqual([]);
  });

  it("keeps the newer price of the snapshot and the stream", () => {
    const base = { EURUSD: q("EURUSD", 1.08, T0 + 500), GBPUSD: q("GBPUSD", 1.27, T0) };
    const merged = mergeQuotes(base, { EURUSD: q("EURUSD", 1.07, T0), GBPUSD: q("GBPUSD", 1.28, T0 + 1), USDJPY: q("USDJPY", 150, T0, 0.01) });
    expect(merged.EURUSD!.bid).toBe(1.08);
    expect(merged.GBPUSD!.bid).toBe(1.28);
    expect(merged.USDJPY!.bid).toBe(150);
    expect(base.GBPUSD.bid).toBe(1.27); // inputs untouched
  });
});

function engineSetup(extra: { quoteStream?: false | { batchMs?: number; maxPerUser?: number }; spread?: boolean } = {}) {
  const feed = new StaticQuoteFeed();
  const engine = createEngineServer({
    pairs: FOREX_PAIRS, settings: { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50, maxQuoteAgeMs: 60_000, ...(extra.spread ? { spread: { EURUSD: { markupPips: 1, minSpreadPips: 0 } } } : {}) },
    store: new MemoryStore(), rulesFor: async () => rules, feed, accounts: async () => [],
    verifyToken: async t => (t === "good" ? "u1" : null), canAccess: async (u, a) => u === "u1" && a === "acc_1", tradingEnabled: async () => true,
    clock: () => T0, ...(extra.quoteStream !== undefined ? { quoteStream: extra.quoteStream } : {}),
  });
  engine.start();
  feed.push({ symbol: "EURUSD", bid: 1.08, ask: 1.0801, time: T0 });
  return { engine, feed };
}

/** A fake node:http request/response pair that records streamed writes. */
async function streamCall(handler: ReturnType<typeof createHttpHandler>, url: string, headers: Record<string, string>, method = "GET") {
  let onClose: (() => void) | null = null;
  const req: NodeLikeRequest = { method, url, headers, on: (_e, l) => { onClose = l; } };
  const out = { statusCode: 0, headers: {} as Record<string, string>, writes: [] as string[], ended: "" as string | null, headersAtFirstWrite: "" };
  await handler(req, {
    set statusCode(v: number) { out.statusCode = v; }, get statusCode() { return out.statusCode; },
    setHeader: (n, v) => { out.headers[n.toLowerCase()] = v; },
    write: c => { if (!out.writes.length) out.headersAtFirstWrite = out.headers["content-type"] ?? ""; out.writes.push(c); },
    end: b => { out.ended = b ?? ""; },
  });
  return { ...out, close: () => onClose?.() };
}

describe("price stream over HTTP (host)", () => {
  it("streams prices as Server-Sent Events to a signed-in visitor, and stops when the visitor leaves", async () => {
    const { engine, feed } = engineSetup({ spread: true });
    const handler = createHttpHandler(engine, { allowedOrigins: [SITE] });
    const r = await streamCall(handler, "/v1/quotes/stream?symbols=EURUSD", { Origin: SITE, Authorization: "Bearer good", Accept: "text/event-stream" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(r.headersAtFirstWrite).toBe("text/event-stream; charset=utf-8"); // no frame before the headers
    expect(r.headers["access-control-allow-origin"]).toBe(SITE);
    expect(r.headers["cache-control"]).toBe("no-store, no-transform");
    expect(r.ended).toBe(""); // still open
    const first = parseStreamQuotes(new SseParser().push(r.writes.join(""))[0].data);
    expect(first).toEqual([engine.venue.quotes.EURUSD]); // the venue's own price, spread markup included
    expect(first[0].ask - first[0].bid).toBeCloseTo(0.0002, 6); // provider spread 1 pip + 1 pip markup
    expect(engine.status().quoteStream).toMatchObject({ open: 1, users: 1 });
    feed.push({ symbol: "GBPUSD", bid: 1.27, ask: 1.2701, time: T0 }); // not asked for
    r.close();
    expect(engine.status().quoteStream).toMatchObject({ open: 0 });
    await engine.stop();
  });

  it("refuses without a valid sign-in, other methods and unknown pairs", async () => {
    const { engine } = engineSetup();
    const handler = createHttpHandler(engine, { allowedOrigins: [SITE] });
    const noToken = await streamCall(handler, "/v1/quotes/stream", { Origin: SITE }, "GET");
    expect(noToken.statusCode).toBe(401);
    expect(JSON.parse(noToken.ended!).error.code).toBe("unauthorized");
    expect(noToken.writes).toEqual([]);
    const post = await streamCall(handler, "/v1/quotes/stream", { Origin: SITE, Authorization: "Bearer good" }, "POST");
    expect(post.statusCode).toBe(405);
    const bad = await streamCall(handler, "/v1/quotes/stream?symbols=XAUUSD", { Origin: SITE, Authorization: "Bearer good" });
    expect(bad.statusCode).toBe(400);
    expect(engine.status().quoteStream).toMatchObject({ open: 0 });
    await engine.stop();
  });

  it("caps the streams one user can open", async () => {
    const { engine } = engineSetup({ quoteStream: { maxPerUser: 1 } });
    const handler = createHttpHandler(engine, { allowedOrigins: [SITE] });
    const a = await streamCall(handler, "/v1/quotes/stream", { Authorization: "Bearer good" });
    expect(a.statusCode).toBe(200);
    const b = await streamCall(handler, "/v1/quotes/stream", { Authorization: "Bearer good" });
    expect(b.statusCode).toBe(429);
    expect(JSON.parse(b.ended!).error.code).toBe("too_many_streams");
    a.close();
    await engine.stop();
  });

  it("says so in /v1/status, and can be switched off (FYNX_ENGINE_QUOTE_STREAM=off)", async () => {
    const on = engineSetup();
    const status = await on.engine.handle({ method: "GET", path: "/v1/status", headers: { authorization: "Bearer good" } });
    expect((status.body as { quoteStream?: boolean }).quoteStream).toBe(true);
    await on.engine.stop();

    const off = engineSetup({ quoteStream: false });
    const s2 = await off.engine.handle({ method: "GET", path: "/v1/status", headers: { authorization: "Bearer good" } });
    expect((s2.body as { quoteStream?: boolean }).quoteStream).toBeUndefined();
    expect(off.engine.status().quoteStream).toBeUndefined();
    const r = await streamCall(createHttpHandler(off.engine, { allowedOrigins: [SITE] }), "/v1/quotes/stream", { Authorization: "Bearer good" });
    expect(r.statusCode).toBe(404);
    await off.engine.stop();

    const env = { FYNX_ENGINE_LEVERAGE: "30", FYNX_ENGINE_COMMISSION_PER_LOT_PER_SIDE: "3.5", FYNX_ENGINE_MAX_LOTS: "50", FYNX_ENGINE_ALLOWED_ORIGINS: SITE };
    expect(readEngineConfig(env, FOREX_PAIRS).quoteStream).toBe(true);
    expect(readEngineConfig({ ...env, FYNX_ENGINE_QUOTE_STREAM: "off" }, FOREX_PAIRS).quoteStream).toBe(false);
    expect(() => readEngineConfig({ ...env, FYNX_ENGINE_QUOTE_STREAM: "maybe" }, FOREX_PAIRS)).toThrow(/FYNX_ENGINE_QUOTE_STREAM must be on or off/);
  });

  it("refuses the stream when the response cannot be written in parts", async () => {
    const { engine } = engineSetup();
    const handler = createHttpHandler(engine, { allowedOrigins: [SITE] });
    const out = { statusCode: 0, text: "" };
    await handler({ method: "GET", url: "/v1/quotes/stream", headers: { authorization: "Bearer good" } }, { set statusCode(v: number) { out.statusCode = v; }, get statusCode() { return out.statusCode; }, setHeader: () => {}, end: b => { out.text = b ?? ""; } });
    expect(out.statusCode).toBe(404);
    expect(engine.status().quoteStream).toMatchObject({ open: 0 });
    await engine.stop();
  });
});

let server: Server | null = null;
afterEach(() => new Promise<void>(r => { cleanup(); if (server) server.close(() => { server = null; r(); }); else r(); }));

describe("price stream end to end (real node:http server and the terminal's gateway)", () => {
  it("delivers new prices to HttpGateway.streamQuotes as they arrive, and stops cleanly", async () => {
    const { engine, feed } = engineSetup({ quoteStream: { batchMs: 50 } });
    server = createServer(createHttpHandler(engine, { allowedOrigins: [SITE] }));
    await new Promise<void>(r => server!.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const gw = new HttpGateway(base, async () => "good", (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), Origin: SITE } }));
    expect((await gw.status()).quoteStream).toBe(true);

    const got: Quote[] = [], states: QuoteStreamState[] = [];
    const stop = gw.streamQuotes({ onQuotes: qs => got.push(...qs), onState: s => states.push(s), symbols: ["EURUSD", "USDJPY"] });
    await waitFor(() => expect(got.map(x => x.bid)).toContain(1.08));
    feed.push({ symbol: "EURUSD", bid: 1.0812, ask: 1.0813, time: T0 + 1 });
    feed.push({ symbol: "GBPUSD", bid: 1.27, ask: 1.2701, time: T0 + 1 });
    await waitFor(() => expect(got.map(x => x.bid)).toContain(1.0812));
    expect(got.every(x => x.symbol === "EURUSD")).toBe(true);
    expect(states).toContain("live");
    stop();
    await waitFor(() => expect(engine.status().quoteStream).toMatchObject({ open: 0 }));
    await engine.stop();
  });
});

describe("HttpGateway price stream: reconnects and gives up sensibly", () => {
  const streamResponse = (text: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });

  it("stops for good when the server does not stream prices", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 }));
    const gw = new HttpGateway("https://engine.example", async () => "t", fetcher);
    const states: QuoteStreamState[] = [];
    gw.streamQuotes({ onQuotes: () => {}, onState: s => states.push(s) });
    await waitFor(() => expect(states.at(-1)).toBe("off"));
    await new Promise(r => setTimeout(r, 30));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("asks for a fresh token after a dropped stream, sends it in the header, and gives up after three refused sign-ins", async () => {
    let n = 0;
    const tokens: string[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      tokens.push((init?.headers as Record<string, string>).Authorization);
      expect(url).toBe("https://engine.example/v1/quotes/stream");
      n++;
      return n === 1 ? streamResponse(sseFrame("quotes", [q("EURUSD", 1.08)])) : new Response("{}", { status: 401 });
    });
    let t = 0;
    const gw = new HttpGateway("https://engine.example", async () => `token-${++t}`, fetcher);
    gw.streamRetryMs = [1, 1, 1];
    const got: Quote[] = [], states: QuoteStreamState[] = [];
    gw.streamQuotes({ onQuotes: qs => got.push(...qs), onState: s => states.push(s) });
    await waitFor(() => expect(states.at(-1)).toBe("off"));
    expect(got).toEqual([q("EURUSD", 1.08)]);
    expect(fetcher).toHaveBeenCalledTimes(4); // one stream, then three refused sign-ins
    expect(tokens).toEqual(["Bearer token-1", "Bearer token-2", "Bearer token-3", "Bearer token-4"]);
  });

  it("stops reconnecting once the terminal closes the stream", async () => {
    const fetcher = vi.fn(async () => { throw new TypeError("offline"); });
    const gw = new HttpGateway("https://engine.example", async () => "t", fetcher);
    gw.streamRetryMs = [5];
    const stop = gw.streamQuotes({ onQuotes: () => {} });
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    stop();
    const calls = fetcher.mock.calls.length;
    await new Promise(r => setTimeout(r, 40));
    expect(fetcher.mock.calls.length).toBe(calls);
  });
});

const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
function localVenue() {
  const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 600_000 });
  const feed = new StaticQuoteFeed(); venue.connect(feed);
  feed.push({ symbol: "EURUSD", bid: 1.08, ask: 1.0801, time: Date.now() });
  return { venue, feed };
}

describe("terminal: prices tick between account refreshes", () => {
  it("useEngine shows streamed prices without waiting for the next account refresh", async () => {
    const { venue, feed } = localVenue();
    await venue.open("acc_1");
    const gw = new LocalGatewayAdapter(venue);
    const { result } = renderHook(() => useEngine("acc_1", gw, { pollMs: 60_000, streamQuotes: true }));
    await waitFor(() => expect(result.current.snapshot?.quotes.EURUSD?.bid).toBe(1.08));
    expect(result.current.quoteStream).toBe("live");
    act(() => { feed.push({ symbol: "EURUSD", bid: 1.0825, ask: 1.0826, time: Date.now() + 1 }); });
    await waitFor(() => expect(result.current.snapshot?.quotes.EURUSD?.bid).toBe(1.0825));
  });

  it("dashboard cards (no streamQuotes) never open a stream", async () => {
    const { venue } = localVenue();
    await venue.open("acc_1");
    const gw = new LocalGatewayAdapter(venue);
    const spy = vi.spyOn(gw, "streamQuotes");
    const { result } = renderHook(() => useEngine("acc_1", gw, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.quoteStream).toBe("off");
  });

  it("Market Watch says prices are live and shows the new bid", async () => {
    const { venue, feed } = localVenue();
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const badge = await screen.findByTestId("quote-stream");
    await waitFor(() => expect(badge).toHaveAttribute("data-state", "live"));
    expect(badge).toHaveTextContent("Live");
    act(() => { feed.push({ symbol: "EURUSD", bid: 1.0833, ask: 1.0834, time: Date.now() + 1 }); });
    await waitFor(() => expect(screen.getByTestId("watch-price-EURUSD")).toHaveTextContent("1.08330"));
  });
});
