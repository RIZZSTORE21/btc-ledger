// BTC Ledger bot: dual-EMA trend following with hard risk control.
//
// The score is final BTC times (1 - worst drawdown), so this bot is built
// to keep the most BTC while giving back the least: it only buys a confirmed
// uptrend, never more than 20% of total holdings per asset, and it sells the
// whole position on a stop-loss, a trailing stop, a take-profit, or a trend
// reversal. It never trades on a single candle's direction alone, unlike the
// momentum baseline, and it never holds through a falling trend.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100, a percent of total holdings).
//   - Read lines until end of input, then exit. Deterministic: no random
//     numbers, no clock, no network — the same candles always give the same
//     decisions, so the two graded runs agree.
//
// What the bot tracks, mirroring the replay's own integer rules:
//   - BTC balance in pBTC (starts 1,000,000,000,000), positions in 10^-12
//     units per asset, and one pending order per asset.
//   - Total holdings E = balance + sum of floor(qty x latest close / 10^12).
//   - A buy's spend is floor(E x pct / 100); it fills at the asset's next
//     candle open, quantity floor(floor(spend x 9970 / 10000) x 10^12 / open).
//   - A sell's amount is floor(floor(E x pct / 100) x 10^12 / latest close),
//     or the whole position when that is as much or more; it fills at the
//     next open, proceeds floor(value(qty, open) x 9970 / 10000).
//   - An order decided on an asset's line fills at that asset's next candle
//     only when the next line closes exactly one step later; otherwise the
//     order was rejected and nothing changed.
//
// Signals, per asset, from closes only (high/low only bound volatility):
//   - Fast EMA span 8 (2h) and slow EMA span 32 (8h); an uptrend is
//     close > fast EMA > slow EMA, a downtrend the reverse.
//   - 8-candle return above +0.5% and 32-candle return above 0 confirm the
//     trend is not one candle's noise.
//   - 8-candle range over close below 15%: no new buy into a wild market.
//   - No trade until 32 closes exist: the slow EMA is not meaningful before.
//   - Stop-loss at 3% below the entry price, trailing stop 3% below the
//     highest close since entry, take-profit at 12% above entry.

const STEP_MS = 15 * 60_000;
const START_BTC = 1_000_000_000_000n;
const P12 = 1_000_000_000_000n;
const BUY_PCT = 20;
const SELL_PCT = 100;
const WARMUP = 32;
const FAST_SPAN = 8;
const SLOW_SPAN = 32;
const RET8_MIN = 0.005;
const VOL_MAX = 0.15;
const STOP_LOSS = 0.97;
const TRAIL_STOP = 0.97;
const TAKE_PROFIT = 1.12;
const HOLD = { action: 'hold' } as const;

/** One asset's state. Prices are BigInt pBTC for accounting, numbers for signals. */
interface AssetState {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaSlow: number | null;
  lastT: number | null;
  lastClose: bigint;
  qty: bigint;
  entry: number | null;
  peak: number | null;
  pending: { side: 'buy' | 'sell'; t: number; pct: number; spend: bigint; qty: bigint } | null;
}

const assets = new Map<string, AssetState>();
let balance: bigint = START_BTC;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], highs: [], lows: [], emaFast: null, emaSlow: null, lastT: null, lastClose: 0n, qty: 0n, entry: null, peak: null, pending: null };
    assets.set(asset, s);
  }
  return s;
}

/** floor(qty x price / 10^12): the replay's value function, in exact integers. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / P12;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) if (s.qty > 0n) e += valueOf(s.qty, s.lastClose);
  return e;
}

/** Spend still waiting to fill on other assets' pending buys. */
function pendingSpendExcept(asset: string): bigint {
  let sum = 0n;
  for (const [name, s] of assets) {
    if (name !== asset && s.pending !== null && s.pending.side === 'buy') sum += s.pending.spend;
  }
  return sum;
}

function ema(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  const alpha = 2 / (span + 1);
  return alpha * price + (1 - alpha) * prev;
}

/**
 * The decision for one candle line. A line it cannot read is answered hold,
 * so the bot stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' || !Number.isSafeInteger(t) ||
    typeof open !== 'string' || typeof high !== 'string' || typeof low !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) || !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;

  const s = stateFor(asset);
  const tN = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const closeN = Number(closeB);
  const highN = Number(high);
  const lowN = Number(low);

  // Settle the pending order: it filled at this candle's open only when this
  // is the very next step; otherwise it was rejected and nothing changed.
  if (s.pending !== null) {
    const p = s.pending;
    s.pending = null;
    if (tN === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const qty = ((p.spend * 9970n) / 10000n * P12) / openB;
        if (qty > 0n) {
          balance -= p.spend;
          s.qty += qty;
          s.entry = Number(openB);
          s.peak = Number(openB);
        }
      } else {
        const proceeds = (valueOf(p.qty, openB) * 9970n) / 10000n;
        balance += proceeds;
        s.qty -= p.qty;
        if (s.qty === 0n) {
          s.entry = null;
          s.peak = null;
        }
      }
    }
  }

  // Record this candle.
  s.closes.push(closeN);
  s.highs.push(highN);
  s.lows.push(lowN);
  // Keep only the last 64 candles: every signal reads at most the last 32
  // closes (and the last 8 highs/lows), so older candles cannot change a
  // decision and memory stays bounded on long runs.
  if (s.closes.length > 64) {
    const drop = s.closes.length - 64;
    s.closes.splice(0, drop);
    s.highs.splice(0, drop);
    s.lows.splice(0, drop);
  }
  s.lastT = tN;
  s.lastClose = closeB;
  s.emaFast = ema(s.emaFast, closeN, FAST_SPAN);
  s.emaSlow = ema(s.emaSlow, closeN, SLOW_SPAN);
  if (s.qty > 0n && s.peak !== null && closeN > s.peak) s.peak = closeN;

  const e = totalHoldings();
  const holding = s.qty > 0n;

  // Exits first: a position is sold whole on any of these, whatever the trend.
  if (holding && s.entry !== null) {
    const downtrend = s.emaFast !== null && s.emaSlow !== null && closeN < s.emaFast && s.emaFast < s.emaSlow;
    const stopLoss = closeN < s.entry * STOP_LOSS;
    const trailStop = s.peak !== null && closeN < s.peak * TRAIL_STOP;
    const takeProfit = closeN > s.entry * TAKE_PROFIT;
    if (downtrend || stopLoss || trailStop || takeProfit) {
      const amount = ((e * BigInt(SELL_PCT)) / 100n * P12) / closeB;
      const qty = amount >= s.qty ? s.qty : amount;
      if (qty > 0n) {
        s.pending = { side: 'sell', t: tN, pct: SELL_PCT, spend: 0n, qty };
        return { action: 'sell', pct: SELL_PCT };
      }
      return HOLD;
    }
  }

  // Entries: only a confirmed uptrend, only when flat, only into calm water.
  if (!holding && s.closes.length >= WARMUP && s.emaFast !== null && s.emaSlow !== null) {
    const uptrend = closeN > s.emaFast && s.emaFast > s.emaSlow;
    const ret8 = closeN / s.closes[s.closes.length - 1 - 8]! - 1;
    const ret32 = closeN / s.closes[s.closes.length - 1 - 32]! - 1;
    const hi = Math.max(...s.highs.slice(-8));
    const lo = Math.min(...s.lows.slice(-8));
    const vol = (hi - lo) / closeN;
    if (uptrend && ret8 > RET8_MIN && ret32 > 0 && vol < VOL_MAX) {
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      if (spend > 0n && spend <= balance - pendingSpendExcept(asset)) {
        s.pending = { side: 'buy', t: tN, pct: BUY_PCT, spend, qty: 0n };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
  }

  return HOLD;
}

/** Every line of stdin, split on "\n" alone and decoded as UTF-8. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
