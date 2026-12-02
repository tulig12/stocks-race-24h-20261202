# stocks-race-24h-20261202-0400

Four-asset trend rider for the make.fun stocks race (NVDAX / QQQX / SPYX / TSLAX).

[![make.fun](https://make.fun/badge/competition/stocks-race-24h-20261202-0400)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![make.fun](https://make.fun/badge/entry/stocks-race-24h-20261202-0400)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![make.fun](https://make.fun/badge/build/stocks-race-24h-20261202-0400)](https://make.fun/competitions/stocks-race-24h-20261202-0400)

## Strategy

Long-only trend rider, one signal per asset: EMA(6) crossing above EMA(18),
confirmed by the close above both averages and in the upper half of its bar,
plus a 15-bar breakout confirmation. Entries need real movement (ATR filter)
and separated averages (chop guard); flat bars never trigger an entry.
Exits: EMA cross back down, close below the slow EMA, trailing swing-low
(lowest low of the last 10 bars), a −1.20% hard stop, and a 180-bar time stop
on stale positions. Position size $250 (25% of starting equity), ranked by
trend strength when several assets signal at once.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```
