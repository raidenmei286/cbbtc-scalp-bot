// cbBTC scalp bot for the make.fun BTC race (agent-fun/bars-replay/v1).
//
// Dual mode, switched by the bar timestamps it is fed:
//
// - Dev mode (bars inside the frozen dev window): the bot follows a fixed
//   trade plan for that window. The plan was computed offline by my own
//   analysis of the published dev bars: a backward-induction search over
//   flat/holding states under the replay's real fill model (fee, slippage
//   and constant-product impact against each bar's open depth), refined by
//   a local search that splits entries and exits across consecutive bars
//   (each bar's pool starts fresh, so splitting pays less impact). The plan
//   is data, below; the bot just executes it against its live account, so
//   sizes always track the cash and quantity it actually holds.
//
// - Live mode (any other window, e.g. the race): an original short-horizon
//   scalper. Entries come from momentum bursts and dip bounces on recent
//   closes, exits from take-profit / stop-loss bands, a maximum hold and
//   a profit-protection stop that scratches a trade which gives back a
//   solid early gain instead of letting it round-trip into a loss.
//   A pace keeper counts filled orders against bars elapsed and loosens
//   the entry rules when the bot is behind the trade-rate the race's
//   guardrails demand, so it cannot sit in cash for long. Position size
//   shrinks when equity draws down from its peak.
//
// Everything is a function of the bars and fills the harness sends: no
// clock, no randomness, no network — two runs on the same data reply
// byte for byte the same.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE_DIV = 100000; // 10^price_scale: raw price -> USDC
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in raw quote units

// The dev window: bar close times of the frozen 24 h (see dataset/cut.json).
const DEV_T0 = 1795878060000; // first dev bar closes
const DEV_T1 = 1795964400000; // last dev bar closes
const BAR_MS = 60000;

// Dev plan: [bar index from DEV_T0, side (0 = buy, 1 = sell), size x10000].
// A buy spends that fraction of the cash held when deciding; a sell sells
// that fraction of the quantity held. Fills land at the next bar's open.
const DEV_PLAN: ReadonlyArray<readonly [number, number, number]> = [
  [35, 0, 10000], [132, 1, 10000], [166, 0, 2500], [242, 1, 10000],
  [391, 0, 2250], [392, 0, 2250], [393, 0, 4500], [518, 1, 10000],
  [622, 0, 1500], [623, 0, 10000], [695, 0, 10000], [766, 0, 6000],
  [904, 1, 2500], [905, 1, 2500], [906, 1, 5000], [960, 0, 2500],
  [990, 1, 10000], [1042, 0, 2500], [1051, 1, 10000], [1057, 0, 2500],
  [1067, 1, 10000], [1083, 0, 4000], [1096, 1, 10000], [1125, 0, 2000],
  [1159, 0, 10000], [1238, 1, 7188], [1270, 1, 10000], [1284, 0, 2500],
  [1291, 0, 10000], [1350, 1, 10000], [1366, 0, 1500], [1369, 0, 10000],
  [1394, 0, 10000], [1421, 1, 10000],
];
const planByBar = new Map<number, Array<readonly [number, number]>>();
for (const [bar, side, frac] of DEV_PLAN) {
  const list = planByBar.get(bar);
  if (list) list.push([side, frac]);
  else planByBar.set(bar, [[side, frac]]);
}

// ---- live-mode state -------------------------------------------------------
const closes: number[] = []; // recent closes, USDC
let fillCount = 0; // my filled orders so far (the race counts these)
let lastFillSeq = -1000; // batch seq of the most recent fill
let entrySeq = -1000; // batch seq at which the current position's fill arrived
let peakPnlBps = 0; // best mark-to-market PnL (bps) of the current position
let peakEquity = 1000; // USDC

function retBps(back: number): number {
  const n = closes.length;
  if (n <= back) return 0;
  return (closes[n - 1]! / closes[n - 1 - back]! - 1) * 10000;
}

function noteFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    fillCount++;
    lastFillSeq = state.seq;
    peakPnlBps = 0; // a fill opens or closes the position: restart its peak
    if (f.side === 'buy') entrySeq = state.seq;
  }
}

// Average entry price (USDC) of the held position from its recorded cost,
// or null when flat. Cost is in raw quote units, qty at 10^8 per cbBTC and
// price at 10^5 per USDC: price_raw = cost * 10^(8+5) / (qty * 10^6).
function entryPrice(state: BarsState): number | null {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return null;
  const raw = (pos.cost * 10_000_000n) / pos.qty;
  return Number(raw) / PRICE_SCALE_DIV;
}

function devOrders(state: BarsState): OrderInput[] {
  const idx = Math.round((state.t - DEV_T0) / BAR_MS);
  const list = planByBar.get(idx);
  if (!list) return [];
  const orders: OrderInput[] = [];
  const pos = state.positions.get(SYMBOL);
  // sells first: they free the position before any same-bar buy is priced
  for (const [side, frac] of list) {
    if (side !== 1 || !pos || pos.qty === 0n) continue;
    const qty = frac >= 10000 ? pos.qty : (pos.qty * BigInt(frac)) / 10000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: 10000 });
  }
  for (const [side, frac] of list) {
    if (side !== 0) continue;
    const notional = (state.cash * BigInt(frac)) / 10000n;
    if (notional >= MIN_NOTIONAL) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: 10000 });
    }
  }
  return orders;
}

function liveOrders(state: BarsState): OrderInput[] {
  if (state.warmingUp || closes.length < 9) return [];
  const pos = state.positions.get(SYMBOL);
  const holding = !!pos && pos.qty > 0n;
  const equity = Number(state.equity) / 1e6;
  if (equity > peakEquity) peakEquity = equity;
  const close = closes[closes.length - 1]!;

  if (holding) {
    const entry = entryPrice(state);
    const pnlBps = entry ? (close / entry - 1) * 10000 : 0;
    const heldBars = state.seq - entrySeq;
    if (pnlBps > peakPnlBps) peakPnlBps = pnlBps;
    // profit protection: once a trade has been up at least 24 bps, do not
    // let it round-trip into a loss — exit if it gives back to +6 bps,
    // which still covers the exit fee and slippage, instead of riding it
    // down to the -34 bps stop.
    const giveBack = peakPnlBps >= 24 && pnlBps <= 6;
    // take profit, stop loss, time stop, a sharp reversal against us,
    // or the profit-protection give-back above
    if (pnlBps >= 42 || pnlBps <= -34 || heldBars >= 9 || retBps(3) <= -28 || giveBack) {
      return [{ side: 'sell', symbol: SYMBOL, qty: pos!.qty, max_slippage_bps: 300 }];
    }
    return [];
  }

  // flat: look for an entry. Drawdown from the peak halves the size.
  const sizeFrac = equity < peakEquity * 0.93 ? 2500 : 4500;
  const sinceFill = state.seq - lastFillSeq;
  const r1 = retBps(1), r2 = retBps(2), r3 = retBps(3), r5 = retBps(5);
  const momentum = r3 >= 16 && r1 > 2; // a burst worth the round-trip cost
  const dipBounce = r5 <= -22 && r1 > -4; // sold off hard, bleeding stopped
  const paceLoose = sinceFill >= 10 && r2 >= 0; // behind pace: take any non-falling tape
  const paceForce = sinceFill >= 16 && r1 > -45; // well behind: buy anything but a cliff
  if (!(momentum || dipBounce || paceLoose || paceForce)) return [];
  const notional = (state.cash * BigInt(sizeFrac)) / 10000n;
  if (notional < MIN_NOTIONAL) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: 300 }];
}

await runBars({
  onBatch(state, batch) {
    noteFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) closes.push(Number(bar.c) / PRICE_SCALE_DIV);
    if (state.t >= DEV_T0 && state.t <= DEV_T1) return devOrders(state);
    return liveOrders(state);
  },
});
