// stocks-race-24h-20261202-0400 — "Slow Trend Rider with Pyramid"
// Long-only slow-trend rider on NVDAX / QQQX / SPYX / TSLAX, 1-minute bars.
//
// v2 rewrite: v1 graded at 4 trades / -$0.23 — its EMA(6)/EMA(18) cross fired
// almost never, its 15-bar breakout test compared the close against a maximum
// that included the close itself (so it could never fire), and its ATR/chop
// filters strangled the few signals left. Offline replay of the dev window
// (own simulator, same fill model as RULES.txt: next-open fill, 10 bps fee,
// 5 bps slippage, a/D impact) showed fast signals lose to the ~42 bps round
// trip, while slow 30-bar momentum with EMA(40)/EMA(120) confirmation and a
// 100 bps trailing stop wins: net +$15.58, 2x-fee +$9.99, 25 trades, 0.9% max
// drawdown, half 1 +$17.10 / half 2 -$1.52 (long-only in a falling half).
//
// Rules per asset:
//  - Entry: 30-bar return >= +40 bps AND EMA(40) above EMA(120), not a flat
//    bar, at most $250 (25% of starting equity), no new entries after bar 1381.
//  - Pyramid: while holding, if the 30-bar return reaches +65 bps and the
//    position is still under $500, add $250 once — winners get bigger.
//  - Exit (whole position): trailing stop 100 bps below the peak close since
//    entry, hard stop -55 bps vs average entry, or EMA(40) below EMA(120).
//  - One position per asset; at most $500 (50% equity cap) per asset.
//  - Deterministic: no clock, no randomness, no network, no files outside repo.
//
// Protocol: agent-fun/bars-replay/v1 via the vendored shim (vendor/makefun-bars.ts).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (validated on the dev window by offline replay) ---
const FAST_LEN = 40; // fast EMA length (bars)
const SLOW_LEN = 120; // slow EMA length (bars)
const MOMENTUM_LOOK = 30; // entry momentum lookback (bars)
const ENTRY_MOM_BPS = 40; // entry: 30-bar return >= +40 bps
const PYRAMID_MOM_BPS = 65; // add-on: 30-bar return >= +65 bps
const ENTRY_SIZE = 250_000_000n; // $250 first buy
const PYRAMID_SIZE = 250_000_000n; // $250 add-on (position cap $500 total)
const MAX_SLIPPAGE_BPS = 200; // 2% — 1m moves are far smaller
const TRAIL_BPS = 100; // trailing stop: 100 bps below peak close since entry
const HARD_STOP_BPS = 55; // hard stop: -55 bps vs average entry price
const NO_ENTRY_AFTER_BAR = 1381; // do not open new trades in the last ~60 bars
const MIN_BARS = SLOW_LEN + 5; // history needed before any signal (125 bars)

interface AssetState {
  closes: number[]; // close prices as floats (USDC per token)
  emaFast: number | null;
  emaSlow: number | null;
  // Position tracking, rebuilt from the fills each batch reports.
  qty: number; // tokens held (0 when flat)
  avgEntry: number; // average fill price (USDC per token), fee excluded
  peak: number; // highest close since entry
  entryBar: number;
  added: boolean; // pyramid add-on already used for this position
}

const assets = new Map<string, AssetState>();
let barsSeen = 0;

function getAsset(sym: string): AssetState {
  let a = assets.get(sym);
  if (a === undefined) {
    a = { closes: [], emaFast: null, emaSlow: null, qty: 0, avgEntry: 0, peak: 0, entryBar: -1, added: false };
    assets.set(sym, a);
  }
  return a;
}

function ema(prev: number | null, price: number, len: number): number {
  if (prev === null) return price;
  const k = 2 / (len + 1);
  return price * k + prev * (1 - k);
}

function priceOf(bar: { c: string }, scale: number): number {
  return Number(BigInt(bar.c)) / 10 ** scale;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    barsSeen++;
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // 1) Fold the fills of the orders decided on the previous batch into
    //    per-asset position tracking (exact fill prices, not decision closes).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const a = getAsset(fill.symbol);
      const scale = state.symbols.get(fill.symbol)?.price_scale ?? 8;
      const qtyScale = state.symbols.get(fill.symbol)?.qty_scale ?? 8;
      const fillQty = Number(BigInt(fill.qty)) / 10 ** qtyScale;
      const fillPrice = Number(BigInt(fill.price)) / 10 ** scale;
      if (fill.side === 'buy') {
        const total = a.qty + fillQty;
        a.avgEntry = total > 0 ? (a.qty * a.avgEntry + fillQty * fillPrice) / total : fillPrice;
        a.qty = total;
        a.peak = Math.max(a.peak, fillPrice);
        if (a.entryBar < 0) a.entryBar = barsSeen;
      } else {
        // Sells in this bot always empty the position.
        a.qty = 0;
        a.avgEntry = 0;
        a.peak = 0;
        a.entryBar = -1;
        a.added = false;
      }
    }

    // 2) Fold this batch's bars into per-asset history.
    for (const bar of batch.bars) {
      const a = getAsset(bar.symbol);
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 8;
      const c = priceOf(bar, scale);
      a.emaFast = ema(a.emaFast, c, FAST_LEN);
      a.emaSlow = ema(a.emaSlow, c, SLOW_LEN);
      a.closes.push(c);
      if (a.closes.length > 400) a.closes.shift();
      if (a.qty > 0 && c > a.peak) a.peak = c;
    }

    const equity = Number(state.equity) / 1e6; // USDC float, for sizing only
    void equity;
    // Cash actually left for buys decided on this batch: the proceeds of this
    // batch's sells never fund a buy of the same reply.
    let cashLeft = state.cash;

    for (const [sym, a] of assets) {
      const close = state.close(sym);
      if (close === null || a.emaFast === null || a.emaSlow === null) continue;
      if (a.closes.length < MIN_BARS) continue;
      const scale = state.symbols.get(sym)?.price_scale ?? 8;
      const c = Number(close) / 10 ** scale;
      const pos = state.positions.get(sym);
      const held = pos !== undefined && pos.qty > 0n && a.qty > 0;
      const ret30 = (c / a.closes[a.closes.length - MOMENTUM_LOOK - 1] - 1) * 10000;

      if (held) {
        // --- exits ---
        const pnlBps = ((c - a.avgEntry) / a.avgEntry) * 10000;
        const trailBps = ((a.peak - c) / a.peak) * 10000;
        const trendBroken = a.emaFast < a.emaSlow;
        if (trailBps >= TRAIL_BPS || pnlBps <= -HARD_STOP_BPS || trendBroken) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        // --- pyramid: trend still accelerating, room under the $500 cap ---
        if (!a.added && ret30 >= PYRAMID_MOM_BPS) {
          const curVal = a.qty * c;
          const room = Math.min(500 - curVal, Number(state.weightRoom(sym)) / 1e6);
          const addUsd = Math.min(Number(PYRAMID_SIZE) / 1e6, room, Number(cashLeft) / 1e6);
          if (addUsd >= 100) {
            const notional = BigInt(Math.floor(addUsd * 1e6));
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= notional;
            a.added = true;
          }
        }
        continue;
      }

      // --- entries (flat in this asset) ---
      if (barsSeen > NO_ENTRY_AFTER_BAR) continue;
      const bar = batch.bars.find((b) => b.symbol === sym);
      if (bar === undefined) continue;
      // Flat bars (o == h == l == c) carry no signal.
      if (bar.o === bar.h && bar.h === bar.l && bar.l === bar.c) continue;
      if (ret30 < ENTRY_MOM_BPS) continue;
      if (a.emaFast <= a.emaSlow) continue;
      const room = state.weightRoom(sym);
      let notional = ENTRY_SIZE;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < 1_000_000n) continue; // below $1 minimum notional
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    }
    return orders;
  },
});
