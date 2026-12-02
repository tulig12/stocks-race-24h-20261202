# stocks-race-24h-20261202-0400

Four-asset trend rider for the make.fun stocks race (NVDAX / QQQX / SPYX / TSLAX).

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/tulig12/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/tulig12/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

## Strategy

Long-only slow-trend rider, one signal per asset: a 30-bar return of at least
+40 bps with EMA(40) above EMA(120), never on a flat bar. First buy $250
(25% of starting equity); if the 30-bar return reaches +65 bps while holding,
one $250 pyramid add takes the position to the $500 (50%) cap. Exits: a
trailing stop 100 bps below the peak close since entry, a −55 bps hard stop
vs the average entry price, or EMA(40) crossing below EMA(120). Positions are
tracked from the fills each batch reports, so stops use exact fill prices.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```
