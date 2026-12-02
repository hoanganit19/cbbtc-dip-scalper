// End-to-end tests of main.ts over a small in-process replay of agent-fun/bars-replay/v1.
// The simulator fills each order at the next bar's open with the fee and slippage of the race
// (price impact left out), which is enough to check the bot's behaviour, not its exact score.
// Run: node --test test/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../main.ts', import.meta.url));
const SYMBOL = 'CBBTC';
const PRICE_SCALE = 5;
const QTY_SCALE = 8;
const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const START = 1_000_000_000n;

interface RunResult {
  replies: string[];
  trades: number;
  maxDrawdown: number;
  finalWeight: number;
  firstBuy: bigint | null;
}

const toPrice = (usd: number): bigint => BigInt(Math.round(usd * 10 ** PRICE_SCALE));
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price * 10n ** 6n) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE);

/** Replay `prices` (one close per minute, open = close of the bar) through main.ts. */
async function replay(prices: number[]): Promise<RunResult> {
  const bot = spawn(process.execPath, [MAIN], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: bot.stdout! })[Symbol.asyncIterator]();
  const send = (msg: unknown): void => {
    bot.stdin!.write(`${JSON.stringify(msg)}\n`);
  };

  let cash = START;
  let qty = 0n;
  let cost = 0n;
  let trades = 0;
  let peak = START;
  let maxDrawdown = 0;
  let firstBuy: bigint | null = null;
  let pending: { side: string; client_id: string; notional_quote_units?: string; qty?: string }[] = [];
  const replies: string[] = [];
  const account = (price: bigint) => ({
    cash_quote_units: cash.toString(),
    positions: qty > 0n ? [{ symbol: SYMBOL, qty: qty.toString(), cost_quote_units: cost.toString() }] : [],
    equity_quote_units: (cash + valueOf(qty, price)).toString(),
  });

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '7',
    symbols: [{ symbol: SYMBOL, mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: PRICE_SCALE, qty_scale: QTY_SCALE }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: START.toString() },
    bar_interval: '1m', first_close_ms: 60_000,
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10_000, shorts: false, leverage: false },
    fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '100000000' },
    latency_bars: 1,
  });

  for (let seq = 0; seq < prices.length; seq++) {
    const p = toPrice(prices[seq]!);
    const fills = [];
    for (const o of pending) {
      const base = { client_id: o.client_id, symbol: SYMBOL, side: o.side, decided_bar: seq - 1, fill_bar: seq };
      if (o.side === 'buy') {
        const spend = BigInt(o.notional_quote_units!);
        const fee = (spend * FEE_BPS) / 10_000n;
        const px = (p * (10_000n + SLIP_BPS)) / 10_000n;
        const got = ((spend - fee) * 10n ** BigInt(QTY_SCALE + PRICE_SCALE)) / (px * 10n ** 6n);
        if (spend > cash || spend < 100_000_000n) throw new Error(`bad buy ${spend} with cash ${cash}`);
        cash -= spend; qty += got; cost += spend; trades++;
        if (firstBuy === null) firstBuy = spend;
        fills.push({ ...base, status: 'filled', reason: null, price: px.toString(), qty: got.toString(), notional_quote_units: spend.toString(), fee_quote_units: fee.toString() });
      } else {
        const q = BigInt(o.qty!);
        if (q > qty || q <= 0n) throw new Error(`bad sell ${q} of ${qty}`);
        const px = (p * (10_000n - SLIP_BPS)) / 10_000n;
        const gross = valueOf(q, px);
        const fee = (gross * FEE_BPS) / 10_000n;
        cost = qty === q ? 0n : cost - (cost * q) / qty;
        cash += gross - fee; qty -= q; trades++;
        fills.push({ ...base, status: 'filled', reason: null, price: px.toString(), qty: q.toString(), notional_quote_units: gross.toString(), fee_quote_units: fee.toString() });
      }
    }
    const acct = account(p);
    const equity = BigInt(acct.equity_quote_units);
    if (equity > peak) peak = equity;
    maxDrawdown = Math.max(maxDrawdown, Number(peak - equity) / Number(peak));
    const pq = p.toString();
    send({
      type: 'batch', seq, t: (seq + 1) * 60_000,
      bars: [{ symbol: SYMBOL, t: (seq + 1) * 60_000, o: pq, h: pq, l: pq, c: pq, v: null, o_depth: ['700000000000'], c_depth: ['700000000000'] }],
      fills, account: acct,
    });
    const { value: line, done } = await lines.next();
    if (done) throw new Error(`bot exited before replying to batch ${seq}`);
    replies.push(line);
    const reply = JSON.parse(line);
    assert.equal(reply.type, 'reply');
    assert.equal(reply.seq, seq);
    // An order decided on the last batch is rejected (after_end): leave it out.
    pending = seq === prices.length - 1 ? [] : reply.orders;
  }
  const last = toPrice(prices[prices.length - 1]!);
  send({ type: 'done', seq: prices.length, reason: 'end_of_data', account: account(last) });
  bot.stdin!.end();
  const code = await new Promise<number | null>((resolve) => bot.on('close', resolve));
  assert.equal(code, 0, 'the bot exits cleanly after done');
  const equity = cash + valueOf(qty, last);
  return { replies, trades, maxDrawdown, finalWeight: Number(valueOf(qty, last)) / Number(equity), firstBuy };
}

/** A seeded random walk of `n` closes around 60,000 with about 7 bps of 1-minute noise. */
function randomWalk(n: number, seed: number): number[] {
  let s = seed >>> 0;
  let p = 60_000;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    p *= 1 + ((s / 2 ** 32) - 0.5) * 0.0024;
    out.push(p);
  }
  return out;
}

test('opens the core position on the first batch', async () => {
  const r = await replay(randomWalk(30, 1));
  assert.ok(r.firstBuy !== null);
  assert.ok(r.firstBuy >= 495_000_000n && r.firstBuy <= 505_000_000n, `first buy ${r.firstBuy} is about half the equity`);
});

test('is deterministic: the same bars give the same replies', async () => {
  const prices = randomWalk(240, 42);
  const a = await replay(prices);
  const b = await replay(prices);
  assert.deepEqual(a.replies, b.replies);
});

test('meets the 20-trade bar within 4 hours of a flat market', async () => {
  const r = await replay(new Array(240).fill(60_000));
  assert.ok(r.trades >= 20, `only ${r.trades} trades`);
});

test('meets the 20-trade bar on a random 4-hour window', async () => {
  for (const seed of [3, 5, 8]) {
    const r = await replay(randomWalk(240, seed));
    assert.ok(r.trades >= 20, `seed ${seed}: only ${r.trades} trades`);
  }
});

test('buys the dip: a sharp drop raises the position to almost all of equity', async () => {
  const prices = [...new Array(60).fill(60_000), 59_000, 58_900, 58_900, 58_900];
  const r = await replay(prices);
  assert.ok(r.finalWeight > 0.9, `weight after the dip ${r.finalWeight.toFixed(3)}`);
});

test('drawdown guard: a 40% crash stays far inside the 25% drawdown bar', async () => {
  const prices = Array.from({ length: 240 }, (_, i) => 60_000 * (1 - (0.4 * i) / 239));
  const r = await replay(prices);
  assert.ok(r.maxDrawdown < 0.2, `max drawdown ${(r.maxDrawdown * 100).toFixed(2)}%`);
  assert.ok(r.finalWeight <= 0.25, `weight after the crash ${r.finalWeight.toFixed(3)}`);
});
