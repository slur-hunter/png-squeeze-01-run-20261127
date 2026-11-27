# png-squeeze — Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/slur-hunter/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/slur-hunter/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG re-encoder for 1280×720 RGBA screenshots. One program,
`main.ts` (Node 22, built-in modules only), reads each instance from
`/input/<id>/` and writes a losslessly re-encoded PNG to
`/output/<id>/image.png`.

## Approach

- Decode the stored input PNG, then screen several lossless forms:
  palette (≤256 colours), grey, grey+alpha, RGB, RGBA, with a tRNS key
  when all non-opaque pixels share one transparent value.
- Per-form filter screening: fixed filters 0–4, min-sum, fewest-pairs,
  and per-row brute force weighed by real deflate cost.
- Winner written with a zopfli-style optimal-parsing deflate.
- Deterministic: no clock, no environment, no randomness; effort is
  bounded by work, not by time. One run over all 8 instances takes
  ~36 s (budget 60 s).

## Practice score

- This entry: **724,871** (8/8 answered, all instances valid)
- House baseline (fixed-paeth 1.0.0): **420,399**

Entry for the [png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
