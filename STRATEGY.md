# BTC Ledger — Strategy

## Goal

The score is `final BTC × (1 − worst drawdown)`, so this bot is built to
keep the most BTC while giving back the least. It only buys a confirmed
uptrend, never risks more than 20% of total holdings on one asset, and it
sells a whole position on a stop-loss, a trailing stop, a take-profit, or a
trend reversal. It never trades on a single candle's direction alone, and it
never holds through a falling trend.

## Signals (per asset, from closes only)

- Fast EMA span 8 (2h) and slow EMA span 32 (8h). Uptrend is
  `close > fast EMA > slow EMA`; downtrend is the reverse.
- Confirmation: 8-candle return above +0.5% and 32-candle return above 0,
  so one candle's noise cannot trigger a buy.
- Calm-water filter: 8-candle range over close below 15% — no new buy into
  a wild market.
- Warm-up: no trade until 32 closes exist, because the slow EMA is not
  meaningful before then.

## Risk control

- Position size: at most 20% of total holdings per buy; at most one pending
  order per asset; a buy only spends BTC that is not already committed to
  another asset's pending buy.
- Stop-loss 3% below entry, trailing stop 3% below the highest close since
  entry, take-profit 12% above entry. Any one of them, or a downtrend,
  sells the whole position.
- Deterministic: no randomness, no clock, no network. The same candles
  always give the same decisions, so the two graded runs agree.

## Practice-window result (1–4 Dec, grade-local)

Final BTC 1.0227 (+2.27%), worst drawdown 2.4%, 27 trades (ETH 5, SOL 9,
RAY 13), 0 of 864 decisions rejected. For comparison, a momentum baseline
on the same window ended at 0.788 BTC with 21.2% drawdown, and holding
1.0 BTC made 0 trades (not a valid entry).

## Implementation notes

- Accounting mirrors the replay's integer rules exactly: BTC balance and
  positions in pBTC (10^-12 BTC), quantities in 10^-12 units, fills at the
  next candle's open with the 0.3% fee (`× 9970 / 10000`).
- History arrays are capped at the last 64 candles: every signal reads at
  most the last 32 closes (plus the last 8 highs/lows), so older candles
  cannot change a decision and memory stays bounded on long runs.
