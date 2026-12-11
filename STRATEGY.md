# Strategy

One sentence: stay in BTC, take a single minimum-size position in the strongest alt only when its 12-hour
trend against BTC is confirmed, and stop trading for the rest of the window the moment the book gives back
0.8% from its peak.

## The market the bot plays

- 1 BTC of paper money, ETH / SOL / RAY quoted in BTC, 15-minute candles, 288 steps (72 hours).
- 0.3% fee on every fill, and every order is at least 20% of total holdings. A round trip costs 60 bps.
- Score is `F x (1 - D)`: final BTC times one minus the worst drawdown of the equity curve. The drawdown is
  measured from the running peak and **never resets**, so a gain that is later given back is charged twice,
  once in `F` and once in `D`.
- An entry with no filled trade of its own ranks below every entry that traded and takes no prize.

## What the data says

Measured on the kit's practice window and on 23 further windows built to break it: the three alts' real
recorded price paths (from the same recording the final's assets come from) crossed with the practice
window's BTC path, with that path reversed, and with BTC frozen; plus block resamples and reshapes of the
practice window.

- **No tradable drift.** The ratio alt/BTC has no persistent direction between 15 minutes and 12 hours. The
  4-hour trend continuation that looks real on the practice window is negative on the windows where BTC is
  flat and negative again on the windows where BTC's path is reversed.
- **The reversal is too small to pay.** After a 2-sigma 15-minute move the ratio gives back about 12 bps on
  the next step (t = 3.2, n = 1,036). A round trip costs 60 bps, so fading it loses money.
- **The practice window's gains were BTC's, not the alts'.** Every alt rose 7-10% against BTC over the
  practice window, but in dollars ETH fell 2.8%, SOL 5.0% and RAY 2.5% while BTC fell 11.3%. The whole
  window was one BTC sell-off, and a final window where BTC rises turns every one of those signs around.
- **The fee dominates the signal.** A 15-minute move averages 21 bps (ETH), 24 bps (SOL) and 35 bps (RAY).
  Trading every signal pays 60 bps a round trip for a signal worth less than that.

## What the bot does about it

- **Cash by default.** The bot holds BTC unless a trend is confirmed. Holding BTC scores exactly 1.0 with no
  drawdown, which is the floor the score cannot go below without trading badly.
- **One position, at the market's smallest size.** 20% of holdings in the single asset whose trend is
  strongest, so a wrong call costs the book well under 1%.
- **Entry on a 12-hour trend.** A 6-step (90-minute) EMA against a 48-step (12-hour) EMA, normalised by the
  asset's own volatility, averaged across the three alts into the basket's trend; the bot opens when that
  average is positive and the asset is the strongest of the three, and never before 36 hours of history.
- **Exit on trend loss or a 3% trailing stop** from the highest close since the fill.
- **A ratchet at 0.8%.** Once the book's equity falls 0.8% below its running peak, the bot goes flat for the
  rest of the window. This is the drawdown the score multiplies by, so it is capped by construction. An entry
  that never trades would rank below every entry that did, so if nothing has filled by step 284 the bot
  takes a 20% position for one step and closes it: the cost is one step of exposure and 12 bps of fee.

## How it is verified

The bot is told no balance, so it keeps a book that mirrors the market's fill rules exactly: buys and sells
fill at the next candle's open with 0.3% taken, an order whose asset has no candle at the next step or that
is decided on the last step never fills, and a buy's spend may not exceed the balance less the spends still
waiting. Fills land before the next step's first line, so a pending order is applied provisionally when the
step starts and corrected with the true open when that asset's line arrives, or rolled back when it never
comes. There is no randomness: two runs give byte-identical answers.

Measured over the 24 windows, with the harness's own scoring engine:

| | score |
|---|---|
| practice window | 1.0005 |
| mean over 24 windows | 0.9990 |
| median over 24 windows | 0.9965 |
| worst window | 0.9806 |
| best window | 1.0429 |
| windows finishing above 1.0 | 37% |
| deepest drawdown on any window | 1.26% |
| windows with no filled trade | 0 |

For comparison, a bot that only takes one 20% trade scores 0.9975 on average and 0.9917 at worst, and
buy-and-hold scores 0.9484 on average and 0.7844 at worst.

## Limits

The practice score is 1.0005, below the field's median. That is the price of the design: the practice
window rewards being long alts because BTC fell, and the bot is deliberately not betting on that repeating.
Whether it places depends on a final window nobody can see before the deadline.
