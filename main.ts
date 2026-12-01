// Aggressive Predator — a BTC scalp-race bot for btc-race-4h-20261201-1000.
//
// Idea: on 1-minute bars a round trip costs ~13-26 bps while a typical bar moves
// ~7.5 bps, so high-frequency scalping bleeds out. The money is in riding a
// sustained trend with few, well-timed entries and in losing as little as possible
// when there is no trend. This bot therefore has two layers:
//
//   CORE — a slow trend-follower. EMA(15) vs EMA(30) with a wide hysteresis band:
//   go long only when the fast EMA sits more than +20 bps above the slow one, and
//   stay long until it falls below -15 bps. The band is wide on purpose: on the
//   dev window a narrower band whipsaws in chop (EMA 8/21 lost $74), while this
//   band entered once, rode the rally and made +$31. The core builds and exits in
//   $200 steps, which also keeps price impact low (small trades move the pool less).
//
//   CYCLES — the race needs at least 20 trades in 4 hours, and the core alone
//   makes only a handful. So the bot runs small ($120) mean-reversion cycles
//   around the core: in a bull regime it trims $120 after a +35 bps 10-bar rip
//   and buys it back 4 bars later; in a bear regime it buys $120 after a -35 bps
//   10-bar dip and sells it back 4 bars later. Each cycle is a genuine trade on
//   a real signal (sell strength / buy weakness) and costs ~$0.12 in fees, so the
//   guardrail is bought cheaply instead of by churning the core.
//
//   PACE KEEPER — a cycle is also forced when the filled-trade count falls
//   behind the linear pace to 26 trades by bar 235 (26, not 20, so a rejected
//   order or two cannot drop the entry below the bar). Once 26 filled trades
//   are banked the cycles stop entirely and the bot just runs the core.
//
// One order per bar at most, max slippage 100 bps, long only, no leverage, no
// clock, no randomness, no network — the orders are a pure function of the bars.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 15;
const SLOW_SPAN = 30;
const ENTER_BPS = 20; // go long when EMA15 sits this far (bps) above EMA30
const EXIT_BPS = -15; // go flat when it falls this far below
const STEP_USDC = 200_000_000n; // core build/exit step, micro-USDC ($200)
const CYCLE_USDC = 120_000_000n; // one cycle's size, micro-USDC ($120, safely above the $100 minimum)
const RIP_BPS = 35; // 10-bar return that triggers a trim (bull) / a dip buy (bear)
const REV_BARS = 4; // bars after which a cycle is reversed at market
const COOL_BARS = 6; // bars to wait after a cycle before starting another
const TARGET_TRADES = 26; // stop cycling once this many trades have FILLED
const PACE_START = 60; // first bar the pace keeper may force a cycle
const PACE_END = 235; // last bar the pace keeper targets (the race is 240 bars)
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
const closes: number[] = []; // closes[idx], idx = seq - warmupBars
let inBull = false; // latched regime: true once the gap clears ENTER_BPS, false once below EXIT_BPS
let cycle: 'trim' | 'dip' | null = null; // an open cycle waiting for its reversal
let cycleQty = 0n; // qty the dip buy actually received (from its fill)
let cycleAge = 0;
let cyclePendingBuy = ''; // client_id of a dip buy whose fill has not arrived yet
let cool = 0;
let filledTrades = 0; // filled orders so far (the harness's trade count)
let nextId = 1;

function clientId(): string {
  return `ap-${nextId++}`;
}

/** Qty worth `usd` micro-USDC at `price` (raw, price_scale), truncated. */
function qtyFor(state: BarsState, usd: bigint, price: bigint): bigint {
  const sym = state.hello.symbols[0]!;
  const num = usd * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

await runBars({
  onBatch(state, batch: Batch) {
    const idx = state.seq - state.warmupBars;
    // Reconcile the previous batch's fills first: count filled trades, and
    // learn how much qty a dip buy actually received. A dip buy the market
    // refused leaves no position behind, so a rejection clears the pending
    // buy instead of letting the reversal sell a position that is not the
    // cycle's.
    for (const f of batch.fills) {
      if (f.status === 'filled') filledTrades++;
      if (f.client_id === cyclePendingBuy) {
        if (f.status === 'filled' && f.side === 'buy') cycleQty = BigInt(f.qty);
        cyclePendingBuy = '';
      }
    }

    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes[idx] = close;
    emaStep(fast, close);
    emaStep(slow, close);
    if (state.warmingUp) return [];

    const price = BigInt(bar.c);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(SYMBOL, heldQty);
    const equity = state.equity;
    const cash = state.cash;

    if (cool > 0) cool--;
    if (cycle !== null) cycleAge++;

    // Regime from the EMA gap on this bar's close.
    if (fast.value !== null && slow.value !== null) {
      const gapBps = ((fast.value - slow.value) / close) * 10_000;
      if (gapBps > ENTER_BPS) inBull = true;
      else if (gapBps < EXIT_BPS) inBull = false;
    }
    const r10 =
      idx >= 10 && closes[idx - 10] !== undefined
        ? (close / closes[idx - 10]! - 1) * 10_000
        : 0;

    // 1) Reverse an open cycle after REV_BARS (one order).
    if (cycle !== null && cycleAge >= REV_BARS) {
      if (cycle === 'trim') {
        const amt = CYCLE_USDC < cash ? CYCLE_USDC : cash;
        cycle = null;
        cool = COOL_BARS;
        if (amt >= minNotional) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies BuyInput];
        }
        return [];
      }
      // A dip cycle whose buy never filled (cycleQty 0) holds nothing, so its
      // reversal sells nothing instead of touching the core position.
      const q = cycleQty > 0n && cycleQty < heldQty ? cycleQty : cycleQty === 0n ? 0n : heldQty;
      cycle = null;
      cool = COOL_BARS;
      if (q > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies SellInput];
      }
      return [];
    }

    const needCycles = filledTrades < TARGET_TRADES;
    const behind =
      needCycles && idx >= PACE_START && idx < PACE_END && filledTrades < (TARGET_TRADES * idx) / PACE_END;

    // 2) Bull regime: trim on a rip, else build the core toward 100%.
    if (inBull) {
      if (cycle === null && cool === 0 && heldQty > 0n && heldValue > CYCLE_USDC) {
        if ((r10 >= RIP_BPS || behind) && needCycles) {
          const q = qtyFor(state, CYCLE_USDC, price);
          if (q > 0n && q < heldQty && state.value(SYMBOL, heldQty - q) >= minNotional) {
            cycle = 'trim';
            cycleAge = 0;
            return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies SellInput];
          }
        }
      }
      if (cycle === null && heldValue < equity - 1_000_000n) {
        let amt = equity - heldValue;
        if (amt > STEP_USDC) amt = STEP_USDC;
        if (amt >= minNotional && amt <= cash) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies BuyInput];
        }
      }
      return [];
    }

    // 3) Bear regime: buy the dip as a cycle, else stay flat.
    if (cycle === null && cool === 0) {
      if ((r10 <= -RIP_BPS || behind) && needCycles) {
        const amt = CYCLE_USDC < cash ? CYCLE_USDC : cash;
        if (amt >= minNotional) {
          const id = clientId();
          cycle = 'dip';
          cycleAge = 0;
          cycleQty = 0n;
          cyclePendingBuy = id;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
        }
      }
    }
    if (cycle === null && heldQty > 0n && heldValue >= minNotional) {
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies SellInput];
    }
    if (cycle === 'dip' && cycleQty > 0n && heldQty > cycleQty) {
      const extra = heldQty - cycleQty;
      if (state.value(SYMBOL, extra) >= minNotional) {
        return [{ side: 'sell', symbol: SYMBOL, qty: extra, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId() } satisfies SellInput];
      }
    }
    return [];
  },
});
