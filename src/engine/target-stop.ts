/**
 * FYNX trading engine: the optional "stop trading when the phase is passed" rule.
 *
 * Today the engine only *reports* a reached target (`target_reached`): the
 * account keeps trading until FYNX Funded's official review moves it on. Some
 * agreements instead end the phase as soon as every objective is met, so a
 * trader cannot give the profit back (or break a loss limit) while waiting for
 * the review. When an evaluation account's purchased rules carry
 * `stop_on_target: true`, the engine:
 *
 * - at the first timer step where the target report is `ready` (profit
 *   target, minimum trading days and best-day rule met, no breach, and no
 *   open trades: the report is never ready while a trade is open), removes
 *   every waiting pending order (`order_cancelled`, reason `target`), sets
 *   the account to `passed` and emits `target_stop`;
 * - from then on refuses new orders and changes (`account_closed`, "This
 *   phase is passed …"), exactly like an account FYNX marked passed;
 * - never closes an open trade, never touches the balance and never decides
 *   the official result: the review still confirms (or rejects) the pass.
 *
 * Funded accounts (no profit target) ignore the rule. Missing rule = today's
 * behaviour (the target is reported, trading goes on).
 *
 * Pure: no clock, no I/O. The server and the terminal use the same functions.
 */

/** True when the account's rules (RuleSet `{ stopOnTarget, profitTargetPercent }`) end the phase on the target. Only an explicit `true` on an account with a target does. */
export const stopsOnTarget = (src: { stopOnTarget?: unknown; profitTargetPercent?: unknown } | null | undefined): boolean =>
  src?.stopOnTarget === true && src.profitTargetPercent !== null && src.profitTargetPercent !== undefined;

/** "Stop on target" from a purchase's rule snapshot: false when missing; unclear values throw (the caller refuses the rules so the account goes to review). */
export function stopOnTargetField(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "" || raw === false || raw === "false") return false;
  if (raw === true || raw === "true") return true;
  throw new Error("Stop on target must be true or false.");
}

/** Plain description of the rule, e.g. for the terminal's Account tab. */
export const TARGET_STOP_RULE_TEXT = "When every objective is met and no trade is open, trading on this phase stops and waiting orders are removed until FYNX Funded's review";

/** What the terminal says under the progress card, before and after the stop. */
export function targetStopNote(snapshot: { targetStop?: { on?: unknown }; state: { status: string; orders: readonly unknown[] }; report?: { targetMet: boolean; ready: boolean } } | null | undefined): string | null {
  if (!snapshot || snapshot.targetStop?.on !== true) return null;
  if (snapshot.state.status === "passed") return "Every objective was met, so trading on this phase has stopped and waiting orders were removed. FYNX Funded now reviews the account; this is not the official result yet.";
  if (snapshot.report?.targetMet) {
    const orders = snapshot.state.orders.length;
    return `Profit target reached. On this account trading stops as soon as every objective is met and no trade is open${orders ? `; your ${orders} waiting order${orders === 1 ? " is" : "s are"} then removed` : ""}.`;
  }
  return null;
}
