// btc-race-24h-bot: a slow-trend bot with partial profit-taking and a volatility filter.
//
// Idea (written from scratch for this bounty): the dev window is a choppy, range-bound
// day where fast signals whipsaw and mean reversion bleeds fees. What survives is a
// slow trend: ride the rare multi-hour moves, sit in cash the rest of the time.
//
//   - Entry: EMA(30) crosses above EMA(120) on 1-minute closes, AND the market has
//     actually moved recently (the 120-bar range before the cross is wider than 0.45%),
//     so flat-market crosses that whipsaw are skipped. Buys the full cash balance.
//   - Partial exit: once the position is up 1.2% from the entry close, sell half.
//     The rest rides until the trend flips (EMA(30) back below EMA(120)) or the price
//     falls 1.0% from its peak since entry (trailing stop).
//   - Guardrail insurance: if no trade has happened by bar 1200 the range filter is
//     dropped, and if still nothing by bar 1400 the bot buys once at market, so the
//     race window's "at least 1 trade" bar is met even on a dead-quiet day.
//
// Deterministic: every decision is a pure function of the bars seen. No clock, no
// environment, no unseeded randomness. Amounts are bigints; indicator math is plain
// IEEE doubles run in the same order every time.
//
// Protocol: agent-fun/bars-replay/v1, via the kit's shim (vendor/makefun-bars.ts).
// Orders decided on the batch of bar t fill at the open of bar t+1, so the bot
// trades the next open, never the close it just saw.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Prices arrive at price_scale 5: raw / 1e5 = USDC.
const PRICE_DIV = 1e5;
const FAST = 30;
const SLOW = 120;
const RANGE_BARS = 120;
const RANGE_MIN = 0.0045; // 0.45%: the 120-bar range must exceed this to enter
const TAKE_PROFIT = 0.012; // sell half at +1.2% from the entry close
const TRAIL = 0.01; // sell the rest 1.0% below the peak close since entry
const RELAX_BAR = 1200; // after this bar, drop the range filter if no trade yet
const LAST_RESORT_BAR = 1400; // after this bar, buy once at market if no trade yet
const MAX_SLIPPAGE_BPS = 10_000;

interface BotMemory {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  prevEmaFast: number;
  prevEmaSlow: number;
  entry: number; // close at the bar the buy was decided on
  peak: number; // highest close since entry
  halfSold: boolean;
  traded: boolean; // at least one buy has filled
  pendingBuy: string | null; // client_id of a buy decided last batch, awaiting its fill
}

const mem: BotMemory = {
  closes: [],
  emaFast: 0,
  emaSlow: 0,
  prevEmaFast: 0,
  prevEmaSlow: 0,
  entry: 0,
  peak: 0,
  halfSold: false,
  traded: false,
  pendingBuy: null,
};

function emaUpdate(prev: number, price: number, n: number): number {
  const k = 2 / (n + 1);
  return price * k + prev * (1 - k);
}

function rangeBeforeCurrent(): number {
  // The range of the RANGE_BARS closes before the current one, as a fraction.
  const c = mem.closes;
  if (c.length < RANGE_BARS + 1) return 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = c.length - RANGE_BARS - 1; i < c.length - 1; i++) {
    if (c[i]! < lo) lo = c[i]!;
    if (c[i]! > hi) hi = c[i]!;
  }
  return (hi - lo) / lo;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(BigInt(bar.c)) / PRICE_DIV;

    // Fold the new close into history and the EMAs (same order every run).
    mem.prevEmaFast = mem.emaFast;
    mem.prevEmaSlow = mem.emaSlow;
    if (mem.closes.length === 0) {
      mem.emaFast = close;
      mem.emaSlow = close;
    } else {
      mem.emaFast = emaUpdate(mem.emaFast, close, FAST);
      mem.emaSlow = emaUpdate(mem.emaSlow, close, SLOW);
    }
    mem.closes.push(close);

    // A buy decided last batch that the market refused: forget the pending entry.
    if (mem.pendingBuy !== null) {
      const fill = batch.fills.find((f) => f.client_id === mem.pendingBuy);
      if (fill !== undefined && fill.status === 'rejected') {
        mem.pendingBuy = null;
        mem.entry = 0;
        mem.peak = 0;
      } else if (fill !== undefined && fill.status === 'filled') {
        mem.traded = true;
        mem.pendingBuy = null;
      }
    }

    // Warm-up batches build history only: never trade on them.
    if (state.warmingUp) return [];

    // Bar index inside the scored window (warm-up bars do not count).
    const idx = mem.closes.length - 1 - state.warmupBars;
    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;

    if (qty > 0n) {
      // In a position: maintain the peak, take half the profit, else trail out.
      if (close > mem.peak) mem.peak = close;
      if (!mem.halfSold && close > mem.entry * (1 + TAKE_PROFIT)) {
        mem.halfSold = true;
        return [{ side: 'sell', symbol: SYMBOL, qty: qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${batch.seq}` }];
      }
      if (mem.emaFast < mem.emaSlow || close < mem.peak * (1 - TRAIL)) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${batch.seq}` }];
      }
      return [];
    }

    // Flat: look for an entry. The slow EMA needs a full window of data first.
    if (idx < SLOW + 2) return [];
    const crossedUp = mem.emaFast > mem.emaSlow && mem.prevEmaFast <= mem.prevEmaSlow;
    if (crossedUp) {
      const rangeOk = rangeBeforeCurrent() > RANGE_MIN;
      const relaxed = idx >= RELAX_BAR && !mem.traded;
      if (rangeOk || relaxed) {
        mem.entry = close;
        mem.peak = close;
        mem.halfSold = false;
        const id = `b${batch.seq}`;
        mem.pendingBuy = id;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }

    // Last resort: guarantee at least one trade in the window.
    if (idx >= LAST_RESORT_BAR && !mem.traded && state.cash > 0n) {
      mem.entry = close;
      mem.peak = close;
      mem.halfSold = true; // hold the whole position to the exit rules
      const id = `b${batch.seq}`;
      mem.pendingBuy = id;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }
    return [];
  },
});
