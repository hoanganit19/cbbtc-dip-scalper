// cbBTC dip scalper: a long-only bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy (one symbol, 1-minute bars, every order fills at the next bar's open):
//   - Core: hold CORE_WEIGHT of equity in the asset from the first batch on.
//   - Dip overlay: track an exponential mean and variance of the closes (span EMA_SPAN bars) and
//     the z-score of each close against them. When the close is more than Z_ENTRY standard
//     deviations under the mean, raise the position to FULL_WEIGHT of equity (buy the dip); when it
//     is more than Z_EXIT above the mean, take profit back down to the core weight.
//   - Drawdown guard: once equity falls DRAWDOWN_GUARD below its peak, hold only RISK_OFF_WEIGHT
//     for the rest of the run, far inside the race's 25% maximum-drawdown bar.
//   - Rebalance only when the gap to the target is at least REBALANCE_MIN, so a drifting price does
//     not churn fees.
//   - Trade quota: the race only ranks bots with at least 20 filled trades, so while fewer than
//     TRADE_QUOTA trades have filled, every QUOTA_EVERY quiet bars the bot sells a QUOTA_SLICE of the
//     position (or buys one when flat); the next batch's rebalance restores the target.
//
// Determinism: no clock, no randomness, no I/O besides the protocol; the statistics run in float64
// on + - * / and sqrt (all correctly rounded in IEEE 754) and every amount is an integer (bigint), so
// the same bars always give the same orders.

import { runBars, type Batch, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const CORE_WEIGHT = 0.5;
const FULL_WEIGHT = 0.995;
const EMA_SPAN = 120;
const Z_ENTRY = 2.0;
const Z_EXIT = 2.0;
/** Equity drawdown from its peak (a fraction) past which the bot goes risk-off for good. */
const DRAWDOWN_GUARD = 0.12;
/** The weight held once risk-off: small, but enough to keep meeting the trade quota. */
const RISK_OFF_WEIGHT = 0.2;
/** Initial standard deviation guess, as a fraction of the first close (about 1-minute BTC noise). */
const INITIAL_SD_FRACTION = 0.0007;
const MAX_SLIPPAGE_BPS = 100;
const TRADE_QUOTA = 24;
const QUOTA_EVERY = 6;

/** Stats of the closes: exponential mean and variance. */
interface Stats {
  mean: number | null;
  variance: number;
}

const stats: Stats = { mean: null, variance: 0 };
const alpha = 2 / (EMA_SPAN + 1);

let symbol: string | null = null;
let dipMode = false;
let riskOff = false;
let peakEquity = 0n;
let filledTrades = 0;
let quietBars = 0;

/** Fold a close into the stats; returns the close's z-score against the stats before it. */
function update(close: number): number {
  if (stats.mean === null) {
    stats.mean = close;
    const sd = close * INITIAL_SD_FRACTION;
    stats.variance = sd * sd;
    return 0;
  }
  const diff = close - stats.mean;
  const sd = Math.sqrt(stats.variance);
  const z = sd > 0 ? diff / sd : 0;
  stats.mean += alpha * diff;
  stats.variance = (1 - alpha) * (stats.variance + alpha * diff * diff);
  return z;
}

/** Quote units worth of `qty` at `price`, and the reverse, using the hello scales. */
function quoteToQty(state: BarsState, sym: string, quote: bigint, price: bigint): bigint {
  const s = state.symbols.get(sym)!;
  return (quote * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
}

function countFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
  }
}

function weightOf(w: number): bigint {
  return BigInt(Math.round(w * 10_000));
}

await runBars({
  onHello(state) {
    symbol = state.hello.symbols[0]!.symbol;
  },
  onBatch(state, batch) {
    countFills(batch);
    const sym = symbol!;
    const bar = batch.bars.find((b) => b.symbol === sym);
    if (bar === undefined) return [];

    const priceScale = state.symbols.get(sym)!.price_scale;
    const close = Number(bar.c) / 10 ** priceScale;
    const z = update(close);
    if (state.warmingUp) return [];

    if (z < -Z_ENTRY) dipMode = true;
    else if (z > Z_EXIT) dipMode = false;

    // Drawdown guard: the race ranks a bot under the bar past a 25% drawdown, so once equity is
    // DRAWDOWN_GUARD below its peak the bot stops buying dips and keeps only a small position.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.equity * 10_000n < peakEquity * (10_000n - weightOf(DRAWDOWN_GUARD))) riskOff = true;

    const price = BigInt(bar.c);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const rebalanceMin = minNotional + minNotional / 20n;
    const quotaSlice = minNotional + minNotional / 10n;
    const held = state.positions.get(sym)?.qty ?? 0n;
    const heldValue = state.value(sym, held);
    const equity = state.equity;
    const weight = riskOff ? RISK_OFF_WEIGHT : dipMode ? FULL_WEIGHT : CORE_WEIGHT;
    const target = (equity * weightOf(weight)) / 10_000n;
    const gap = target - heldValue;

    const orders: (BuyInput | SellInput)[] = [];
    if (gap >= rebalanceMin) {
      let spend = gap < state.cash ? gap : state.cash;
      const room = state.weightRoom(sym);
      if (spend > room) spend = room;
      if (spend >= minNotional) orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (-gap >= rebalanceMin) {
      const sellValue = -gap;
      const rest = heldValue - sellValue;
      const qty = rest < minNotional ? held : quoteToQty(state, sym, sellValue, price);
      if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    if (orders.length > 0) {
      quietBars = 0;
      return orders;
    }

    quietBars++;
    if (filledTrades < TRADE_QUOTA && quietBars >= QUOTA_EVERY) {
      quietBars = 0;
      if (heldValue >= quotaSlice + minNotional) {
        orders.push({ side: 'sell', symbol: sym, qty: quoteToQty(state, sym, quotaSlice, price), max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (state.cash >= quotaSlice) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: quotaSlice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
