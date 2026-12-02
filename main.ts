// stocks-race-24h-20261202-0400 — "Four-Asset Trend Rider"
// Long-only trend rider on NVDAX / QQQX / SPYX / TSLAX, 1-minute bars.
// Per-asset EMA(6)/EMA(18) cross + breakout confirmation, volatility filter,
// trailing swing-low exit, hard stop, time stop. Deterministic: no clock,
// no randomness, no network, no files outside the repo.
//
// Protocol: agent-fun/bars-replay/v1 via the vendored shim (vendor/makefun-bars.ts).
// Every amount is integer micro-USDC (quote units); prices are BigInt at price_scale.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen from the dev window: NVDA/TSLA move, SPY/QQQ barely do) ---
const FAST_LEN = 6; // fast EMA length (bars)
const SLOW_LEN = 18; // slow EMA length (bars)
const BREAKOUT_LEN = 15; // entry breakout lookback (bars)
const TRAIL_LEN = 10; // trailing exit: lowest low of last N bars
const ATR_LEN = 10; // volatility lookback (bars)
const MIN_ATR_BPS = 6; // skip entries when recent true range is below this (bps of price)
const MIN_TREND_BPS = 3; // skip entries when |EMAfast - EMAslow| is below this (bps)
const TARGET_NOTIONAL = 250_000_000n; // $250 per position (25% of $1,000 start)
const MAX_SLIPPAGE_BPS = 200; // 2% — 1m moves are far smaller; fills must not be rejected
const HARD_STOP_BPS = 120; // sell the whole position at -1.20% vs entry
const TIME_STOP_BARS = 180; // flatten a stale position after this many bars if not up >= 30 bps
const TIME_STOP_MIN_BPS = 30;
const NO_ENTRY_AFTER_BAR = 1410; // do not open new trades in the last 30 bars
const MIN_BARS = 30; // history needed before any signal

interface AssetState {
  closes: number[]; // close prices as floats (USDC per token)
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaSlow: number | null;
  prevFast: number | null;
  prevSlow: number | null;
  atr: number | null; // mean true range, price units
  entryPrice: number | null; // close at the bar the buy was decided on
  entryBar: number;
  highestSinceEntry: number;
}

const assets = new Map<string, AssetState>();
let barsSeen = 0;

function getAsset(sym: string): AssetState {
  let a = assets.get(sym);
  if (a === undefined) {
    a = {
      closes: [], highs: [], lows: [],
      emaFast: null, emaSlow: null, prevFast: null, prevSlow: null,
      atr: null, entryPrice: null, entryBar: -1, highestSinceEntry: 0,
    };
    assets.set(sym, a);
  }
  return a;
}

function ema(prev: number | null, price: number, len: number): number {
  if (prev === null) return price;
  const k = 2 / (len + 1);
  return price * k + prev * (1 - k);
}

function maxClose(a: AssetState, n: number): number {
  let m = -Infinity;
  const arr = a.closes;
  for (let i = Math.max(0, arr.length - n); i < arr.length; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function minLow(a: AssetState, n: number): number {
  let m = Infinity;
  const arr = a.lows;
  for (let i = Math.max(0, arr.length - n); i < arr.length; i++) if (arr[i] < m) m = arr[i];
  return m;
}

function meanTrueRange(a: AssetState, n: number): number {
  const len = a.closes.length;
  if (len < 2) return 0;
  let sum = 0;
  let cnt = 0;
  for (let i = Math.max(1, len - n); i < len; i++) {
    const tr = Math.max(
      a.highs[i] - a.lows[i],
      Math.abs(a.highs[i] - a.closes[i - 1]),
      Math.abs(a.lows[i] - a.closes[i - 1]),
    );
    sum += tr;
    cnt++;
  }
  return cnt === 0 ? 0 : sum / cnt;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    barsSeen++;
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // Fold this batch's bars into per-asset history first.
    for (const bar of _batch.bars) {
      const a = getAsset(bar.symbol);
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 8;
      const div = 10 ** scale;
      const o = Number(BigInt(bar.o)) / div;
      const h = Number(BigInt(bar.h)) / div;
      const l = Number(BigInt(bar.l)) / div;
      const c = Number(BigInt(bar.c)) / div;
      void o;
      a.prevFast = a.emaFast;
      a.prevSlow = a.emaSlow;
      a.emaFast = ema(a.emaFast, c, FAST_LEN);
      a.emaSlow = ema(a.emaSlow, c, SLOW_LEN);
      a.closes.push(c);
      a.highs.push(h);
      a.lows.push(l);
      if (a.closes.length > 400) {
        a.closes.shift();
        a.highs.shift();
        a.lows.shift();
      }
      a.atr = meanTrueRange(a, ATR_LEN);
      if (a.entryPrice !== null && c > a.highestSinceEntry) a.highestSinceEntry = c;
    }

    // Rank entry candidates by trend strength so concurrent signals do not
    // pile the whole equity into correlated assets at once.
    interface Candidate { sym: string; strength: number }
    const candidates: Candidate[] = [];

    for (const [sym, a] of assets) {
      const pos = state.positions.get(sym);
      const close = state.close(sym);
      if (close === null || a.emaFast === null || a.emaSlow === null) continue;
      const c = Number(close) / 10 ** (state.symbols.get(sym)?.price_scale ?? 8);
      const held = pos !== undefined && pos.qty > 0n;

      if (held) {
        // --- exits (checked before entries so a flat position never re-enters same bar) ---
        const entry = a.entryPrice ?? c;
        const pnlBps = ((c - entry) / entry) * 10000;
        const trail = minLow(a, TRAIL_LEN);
        const crossedDown = a.prevFast !== null && a.prevSlow !== null &&
          a.prevFast > a.prevSlow && a.emaFast < a.emaSlow;
        const belowSlow = c < a.emaSlow;
        const hardStop = pnlBps <= -HARD_STOP_BPS;
        const trailHit = trail !== Infinity && c < trail && pnlBps > -HARD_STOP_BPS;
        const stale = a.entryBar >= 0 && barsSeen - a.entryBar >= TIME_STOP_BARS &&
          pnlBps < TIME_STOP_MIN_BPS;
        if (crossedDown || belowSlow || hardStop || trailHit || stale) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.entryPrice = null;
          a.entryBar = -1;
        }
        continue;
      }

      // --- entries (flat in this asset) ---
      if (barsSeen > NO_ENTRY_AFTER_BAR) continue;
      if (a.closes.length < MIN_BARS) continue;
      if (a.prevFast === null || a.prevSlow === null) continue;
      const crossedUp = a.prevFast <= a.prevSlow && a.emaFast > a.emaSlow;
      const breakout = c > maxClose(a, BREAKOUT_LEN + 1) && a.emaFast > a.emaSlow;
      // Flat bars (o == h == l == c) carry no signal: a cross printed only by a
      // flat close is not a trend.
      const lastBar = _batch.bars.find((b) => b.symbol === sym);
      const flatBar = lastBar !== undefined && lastBar.o === lastBar.h && lastBar.h === lastBar.l && lastBar.l === lastBar.c;
      if (flatBar) continue;
      if (!crossedUp && !breakout) continue;
      // Volatility filter: the tape must actually be moving.
      const atrBps = a.atr !== null && c > 0 ? (a.atr / c) * 10000 : 0;
      if (atrBps < MIN_ATR_BPS) continue;
      // Regime filter: the two averages must be separated, not tangled (chop).
      const trendBps = (Math.abs(a.emaFast - a.emaSlow) / c) * 10000;
      if (trendBps < MIN_TREND_BPS) continue;
      // Close must confirm: above both averages and in the upper half of its bar.
      const bar = _batch.bars.find((b) => b.symbol === sym);
      if (bar === undefined) continue;
      const scale = state.symbols.get(sym)?.price_scale ?? 8;
      const div = 10 ** scale;
      const h = Number(BigInt(bar.h)) / div;
      const l = Number(BigInt(bar.l)) / div;
      if (c < a.emaFast || c < a.emaSlow) continue;
      if (h > l && c < l + 0.5 * (h - l)) continue;
      candidates.push({ sym, strength: trendBps });
    }

    // Strongest trend first; cap concurrent exposure by cash actually held.
    candidates.sort((x, y) => y.strength - x.strength);
    let cashLeft = state.cash;
    for (const cand of candidates) {
      if (orders.length >= 16) break;
      const a = assets.get(cand.sym)!;
      const close = state.close(cand.sym);
      if (close === null) continue;
      const room = state.weightRoom(cand.sym);
      let notional = TARGET_NOTIONAL;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < 1_000_000n) continue; // below $1 minimum notional
      orders.push({ side: 'buy', symbol: cand.sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      const scale = state.symbols.get(cand.sym)?.price_scale ?? 8;
      a.entryPrice = Number(close) / 10 ** scale;
      a.entryBar = barsSeen;
      a.highestSinceEntry = a.entryPrice;
    }
    return orders;
  },
});
