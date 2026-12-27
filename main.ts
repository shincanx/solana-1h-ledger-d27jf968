// Cap-Ledger Schedule, Breadth-Armed Washout Rider.
//
// A deterministic, causal paper-trading bot for make.fun's solana-bars-1h
// template (agent-fun/bars-replay/v1). It only ever looks at bars that have
// already closed: every decision on batch k uses opens/closes up to k, and
// the harness fills those orders at the open of bar k+1.
//
// Design, in two sleeves that share one cap ledger:
//
// 1. Washout core (the rider). The bot tracks a 24-bar breadth gauge: the
//    mean 24h return across the whole seven-asset universe. When breadth
//    capitulates (mean 24h return at or below -4%), the core is "armed"
//    for a window of bars. While armed it buys the most washed-out assets
//    (21-bar return at or below -4%), ranked by washout depth plus the
//    latest gap (a washed-out asset gapping up shows a returning bid),
//    sizing each
//    position to just under the harness weight cap (24.9% of equity versus
//    the 2500 bps cap). Buys carry a tight max_slippage_bps, so an order
//    only fills if the next open has not already run away from the close
//    the decision was based on: the schedule is conditional, never chasing.
//    Exits are a take-profit after a minimum holding age, a hard stop, or
//    a conditional sell (max_slippage_bps = 0, so it only fills into an
//    up-gap) once the position is old.
//
// 2. Rotation sleeve (the schedule). Idle cash is not left entirely idle:
//    a small ledger sleeve rotates a single near-cap slot into the asset
//    with the strongest short-horizon schedule score, combining the latest
//    gap (open versus prior close), the intra-bar move, a nine-bar washout
//    term and a three-bar return term. It only enters on a strong score,
//    takes profit quickly, and otherwise exits through a conditional sell
//    that only fills into strength, with a hard age cap.
//
// Cap ledger: before any buy is emitted the bot recomputes, in integer
// quote units (bigint), the cash already committed by earlier orders in
// the same reply and each symbol's remaining room under max_weight_bps
// (held value at the latest close plus buys already scheduled in this
// reply). A buy is clipped to the smallest of its target room, the
// uncommitted cash and the cap room, and dropped if it would fall below a
// minimum useful size. Sells are emitted before buys so that, at the
// shared next open, a sell walks its pool before any same-symbol buy
// meets it. Sell proceeds never fund same-reply buys in this harness, so
// the ledger never counts them.
//
// Everything is deterministic: no clock, no environment, no randomness.
// Ties in every ranking break on the symbol name, so two executions of the
// same window produce byte-identical replies.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- washout core parameters -------------------------------------------
const CORE_LOOKBACK = 21; // bars for an asset's washout depth
const BREADTH_LOOKBACK = 24; // bars for the universe breadth gauge
const BREADTH_ARM = -0.04; // arm the core at/below this mean return
const ARM_WINDOW = 12; // bars the core stays armed after capitulation
const WASHOUT_MIN = 0.04; // asset 21-bar fall needed to be bought
const CORE_WEIGHT_BPS = 2490n; // target weight, just under the 2500 cap
const CORE_MAX_POSITIONS = 7; // cash in the ledger, not this, binds first
const CORE_BUY_SLIPPAGE_BPS = 40; // conditional entry: do not chase a runaway open
const CORE_SELL_SLIPPAGE_BPS = 0; // conditional exit: only sell into an up-gap
const TAKE_PROFIT = 0.03;
const TAKE_PROFIT_AGE = 3;
const STOP_LOSS = 0.05;
const STOP_LOSS_AGE = 8;
const CORE_MAX_HOLD = 72;
const MIN_BUY_BPS = 100n; // drop buys smaller than 1% of equity

// --- rotation sleeve parameters ----------------------------------------
const SLEEVE_WEIGHT_BPS = 2490n;
const SLEEVE_BUDGET_BPS = 2500n; // total sleeve exposure budget
const SLEEVE_MAX_POSITIONS = 1;
const SLEEVE_SCORE_MIN = 0.03;
const SLEEVE_BUY_SLIPPAGE_BPS = 10_000;
const SLEEVE_SELL_SLIPPAGE_BPS = 0; // only exit into an up-gap
const SLEEVE_HOLD = 1;
const SLEEVE_MAX_HOLD = 6;
const SLEEVE_TAKE_PROFIT = 0.012;
const SLEEVE_STOP_LOSS = 0.04;
// schedule score weights: gap, intra-bar, nine-bar washout, 3-bar return
const W_GAP = 4.0;
const W_INTRA = 1.0;
const W_WASH = 0.3;
const W_RET = 0.6;
const SLEEVE_WASH_LOOKBACK = 9;
const SLEEVE_RET_LOOKBACK = 3;

/** Bar history by symbol and seq, as plain prices (scaled by price_scale). */
const opens = new Map<string, Map<number, number>>();
const closes = new Map<string, Map<number, number>>();
/** Seq each held position was first seen, for holding-age rules. */
const entrySeq = new Map<string, number>();
/** Sleeve positions by symbol, with the seq they were first seen held. */
const sleeve = new Map<string, number>();
let armedUntil = -1;
let counter = 0;

const clientId = (prefix: string) => `${prefix}${++counter}`;

function ret(symbol: string, seq: number, lookback: number): number {
  const series = closes.get(symbol);
  const now = series?.get(seq);
  const then = series?.get(seq - lookback);
  if (now === undefined || then === undefined || then === 0) return 0;
  return now / then - 1;
}

function gap(symbol: string, seq: number): number {
  const open = opens.get(symbol)?.get(seq);
  const prevClose = closes.get(symbol)?.get(seq - 1);
  if (open === undefined || prevClose === undefined || prevClose === 0) return 0;
  return open / prevClose - 1;
}

function intra(symbol: string, seq: number): number {
  const open = opens.get(symbol)?.get(seq);
  const close = closes.get(symbol)?.get(seq);
  if (open === undefined || close === undefined || open === 0) return 0;
  return close / open - 1;
}

function record(state: BarsState, batch: { seq: number; bars: readonly { symbol: string; o: string; c: string }[]; fills: readonly { status: string; side: string; client_id: string; symbol: string }[] }): void {
  const seq = batch.seq;
  for (const bar of batch.bars) {
    const scale = 10 ** state.symbols.get(bar.symbol)!.price_scale;
    if (!opens.has(bar.symbol)) opens.set(bar.symbol, new Map());
    if (!closes.has(bar.symbol)) closes.set(bar.symbol, new Map());
    opens.get(bar.symbol)!.set(seq, Number(BigInt(bar.o)) / scale);
    closes.get(bar.symbol)!.set(seq, Number(BigInt(bar.c)) / scale);
  }
  // Fills tell us which sleeve buys actually landed.
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy' && fill.client_id.startsWith('sb')) {
      sleeve.set(fill.symbol, seq);
    }
  }
  for (const symbol of state.positions.keys()) {
    if (!entrySeq.has(symbol)) entrySeq.set(symbol, seq);
  }
  for (const symbol of [...entrySeq.keys()]) {
    if (!state.positions.has(symbol)) entrySeq.delete(symbol);
  }
  for (const symbol of [...sleeve.keys()]) {
    if (!state.positions.has(symbol)) sleeve.delete(symbol);
  }
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    record(state, batch);
    if (state.warmingUp) return [];
    const symbols = [...state.symbols.keys()].sort();
    const equity = state.equity;
    if (equity <= 0n) return [];
    const held = symbols.filter((s) => state.positions.has(s));

    // Breadth gauge: capitulation arms the washout core.
    const breadth = symbols.reduce((sum, s) => sum + ret(s, seq, BREADTH_LOOKBACK), 0) / symbols.length;
    if (breadth <= BREADTH_ARM) armedUntil = seq + ARM_WINDOW;
    const armed = seq <= armedUntil;

    const orders: OrderInput[] = [];

    // --- exits first ----------------------------------------------------
    for (const symbol of held) {
      const pos = state.positions.get(symbol)!;
      const value = state.value(symbol, pos.qty);
      const gain = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const age = seq - (entrySeq.get(symbol) ?? seq);
      let doSell = false;
      let sellBps = CORE_SELL_SLIPPAGE_BPS;
      if (sleeve.has(symbol)) {
        const sleeveAge = seq - sleeve.get(symbol)!;
        if (gain >= SLEEVE_TAKE_PROFIT || gain <= -SLEEVE_STOP_LOSS) {
          doSell = true;
          sellBps = 10_000;
        } else if (sleeveAge >= SLEEVE_MAX_HOLD) {
          doSell = true;
          sellBps = 10_000;
        } else if (sleeveAge >= SLEEVE_HOLD) {
          doSell = true;
          sellBps = SLEEVE_SELL_SLIPPAGE_BPS;
        }
      } else if (gain >= TAKE_PROFIT && age >= TAKE_PROFIT_AGE) {
        doSell = true;
        sellBps = 10_000;
      } else if (gain <= -STOP_LOSS && age >= STOP_LOSS_AGE) {
        doSell = true;
        sellBps = 10_000;
      } else if (age >= CORE_MAX_HOLD) {
        doSell = true; // conditional: only into an up-gap
      }
      if (doSell) {
        orders.push({ side: 'sell', client_id: clientId('x'), symbol, qty: pos.qty, max_slippage_bps: sellBps });
      }
    }

    // --- cap ledger for buys -------------------------------------------
    // cashLeft and boughtBy mirror the harness decision checks exactly:
    // accepted buys in this reply spend cash and consume cap room; sells
    // fund nothing until they fill at the next open.
    let cashLeft = state.cash;
    const boughtBy = new Map<string, bigint>();
    const minBuy = (MIN_BUY_BPS * equity) / BPS;
    const capTotal = (BigInt(state.hello.caps.max_weight_bps) * equity) / BPS;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const scheduleBuy = (symbol: string, targetBps: bigint, buyBps: number, prefix: string): boolean => {
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = state.value(symbol, heldQty);
      const targetRoom = (targetBps * equity) / BPS - heldValue;
      const capRoom = capTotal - heldValue - (boughtBy.get(symbol) ?? 0n);
      let amount = targetRoom;
      if (capRoom < amount) amount = capRoom;
      if (cashLeft < amount) amount = cashLeft;
      if (amount < minBuy || amount < minNotional) return false;
      orders.push({ side: 'buy', client_id: clientId(prefix), symbol, notional_quote_units: amount, max_slippage_bps: buyBps });
      cashLeft -= amount;
      boughtBy.set(symbol, (boughtBy.get(symbol) ?? 0n) + amount);
      return true;
    };

    // --- washout core entries ------------------------------------------
    if (armed) {
      // Rank by washout depth plus the latest gap: a washed-out asset whose
      // open already gapped up is showing the first sign of a bid returning.
      const coreScore = (s: string): number => -ret(s, seq, CORE_LOOKBACK) + gap(s, seq);
      const ranked = [...symbols].sort((a, b) => coreScore(b) - coreScore(a) || (a < b ? -1 : 1));
      let corePositions = held.filter((s) => !sleeve.has(s)).length;
      for (const symbol of ranked) {
        if (-ret(symbol, seq, CORE_LOOKBACK) < WASHOUT_MIN) continue;
        if (sleeve.has(symbol)) continue;
        if (!state.positions.has(symbol) && corePositions >= CORE_MAX_POSITIONS) continue;
        if (scheduleBuy(symbol, CORE_WEIGHT_BPS, CORE_BUY_SLIPPAGE_BPS, 'cb')) {
          if (!state.positions.has(symbol)) corePositions++;
        }
      }
    }

    // --- rotation sleeve entry -----------------------------------------
    const sleeveValue = [...sleeve.keys()].reduce((sum, s) => sum + state.value(s, state.positions.get(s)?.qty ?? 0n), 0n);
    if (sleeve.size < SLEEVE_MAX_POSITIONS && sleeveValue < (SLEEVE_BUDGET_BPS * equity) / BPS) {
      const scheduleScore = (symbol: string): number =>
        W_GAP * gap(symbol, seq) +
        W_INTRA * intra(symbol, seq) +
        W_WASH * -ret(symbol, seq, SLEEVE_WASH_LOOKBACK) +
        W_RET * ret(symbol, seq, SLEEVE_RET_LOOKBACK);
      const ranked = [...symbols].sort((a, b) => scheduleScore(b) - scheduleScore(a) || (a < b ? -1 : 1));
      for (const symbol of ranked) {
        if (scheduleScore(symbol) < SLEEVE_SCORE_MIN) continue;
        if (state.positions.has(symbol)) continue;
        if (scheduleBuy(symbol, SLEEVE_WEIGHT_BPS, SLEEVE_BUY_SLIPPAGE_BPS, 'sb')) break;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
