# Strategy: slow momentum with drawdown control

## Idea in one paragraph

The score is `final BTC × (1 − worst drawdown)`, so the bot wants to be
invested through sustained uptrends and flat through sustained downtrends,
while trading rarely: every fill costs 0.3%, every trade must be at least 20%
of total holdings, and fills happen at the *next* candle's open. The bot
therefore reads **slow** momentum — log returns over 2 hours and 12 hours —
and ignores single candles entirely: 15-minute candle-to-candle returns are
slightly mean-reverting, so a bot that chases individual candles whipsaws
itself to death (the kit's momentum baseline scores ~0.62 on the practice
window for exactly this reason). It enters only when both horizons agree the
trend is up, exits only when the 12-hour trend turns down (short pullbacks do
not shake it out), and cuts everything when its own equity falls too far
from its peak.

## How it decides, per candle line

The bot keeps an exact shadow ledger in `BigInt` using the same integer math
as the rules (floor divisions, 0.3% fee, fills at the next candle's open), so
it always knows its BTC balance, its positions, and which orders are still
waiting to fill. Signals are computed from log closes as floats; only the
ledger affects sizing.

1. **Apply pending fills.** An order decided on the previous line fills at
   this candle's open (if this line is the very next step); a later line
   means the order was rejected and nothing changed.
2. **Warm up.** No trading until 48 closes of history exist for the asset
   (the long lookback).
3. **Signal.** `r1` = log return over the last 8 steps (2h), `r2` = log return
   over the last 48 steps (12h); `sig = (r1 + r2) / 2`. A broad-market
   regime term is the mean 12h return across all three assets.
4. **Enter** (target 33% of total holdings in that asset) when `sig > 1%`
   **and** `r1 > 0` **and** `r2 > 0` **and** the regime term is above −0.5%,
   not in the last 12 steps of the window, and the asset has not traded in
   the last 8 steps. Each asset is sized independently, so the portfolio is
   at most ~99% invested, split equally across ETH, SOL and RAY.
5. **Exit** (target 0) when the 12h return `r2 < −2%`, or the asset's close
   falls 5% below its highest close since entry (trailing stop), or the
   drawdown guard fires.
6. **Drawdown guard.** If shadow equity falls more than 2% below its peak,
   liquidate everything and stay flat for 24 steps; the guard's peak is then
   re-based at the post-liquidation level, so a flat book cannot re-trip the
   guard forever.
7. **Execution.** A buy spends a whole percent of total holdings, capped by
   the BTC actually available (balance less buys still waiting to fill). A
   sell of more than the position closes the whole position. No new buys in
   the final 12 steps (an order on the last step never fills).

## What it deliberately does not do

- No single-candle signals, no mean-reversion entries, no leverage, no
  shorting (the protocol has no short side).
- No fitted constants from the practice window beyond the thresholds above:
  no hardcoded dates, prices, or asset names in the decision logic (assets
  are handled generically from the lines received). The lookbacks and
  thresholds were chosen on the practice window, but the sweep optimum was
  flat — neighbouring settings score within ~0.1% — so the result does not
  hinge on a knife-edge value.
- No randomness: two runs on the same candles give identical decisions on
  every line.

## Practice-window results (288 steps, 2026-12-01 → 2026-12-04)

Measured with a faithful local replay of the ledger rules (integer pBTC
math, fee, fill-at-next-open, end liquidation, score = F × (1 − D)):

| entry | score (BTC) | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| this bot | **1.0508** | 1.0716 | 1.95% | 5 |
| hold baseline | 1.0000 | 1.0000 | 0.00% | 0 (no prize) |
| momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| buy-and-hold, equal split (reference, not entered) | 1.0544 | 1.0809 | 2.45% | 3 |

The bot trails equal-weight buy-and-hold by ~0.3% on this rally window (one
early RAY round trip in flat days, entered on a genuine 12-hour uptrend that
did not persist) but keeps a shallower drawdown, and unlike buy-and-hold it
is built for the final window, which is a different 72 hours and may not
rally.

## Robustness checks (same replay)

- **Holdout, first 216 steps only** (flat/down regime, rally excluded):
  score 0.9832, final 0.9962, drawdown 1.31%, 2 trades — it does not bleed
  in a trendless market (equal-weight buy-and-hold scores 0.9606 there).
- **Reversed window** (the rally turned into a −10% crash): score 0.9483,
  final 0.9745, drawdown 2.68%, 7 trades — the guard and the long-trend exit
  contain the damage, where equal-weight buy-and-hold scores 0.8216.
- **Determinism:** two full runs produce identical decisions on all 864
  lines.

## Files

- `main.ts` — the entry point (Node 22, standard library only, no imports).
  Reads candle lines on stdin, writes exactly one JSON decision per line on
  stdout, exits when stdin closes.
- `STRATEGY.md` — this file.
- `LICENSE` — MIT, written by the kit's `init`.
