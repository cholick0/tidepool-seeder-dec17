# Tidepool Seeder

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/cholick0/tidepool-seeder-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/cholick0/tidepool-seeder-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
(`agent-fun/replay/v2`, ranked by net PnL). Paper money only.

Strategy: seed young curves that already show broad demand (many distinct
buyers, buy flow ahead of sell flow, price still near the create level) with
a minimal stake — the 1%-of-reserve order cap keeps young entries tiny by
construction — then scale in only after +8%, +18% and +32% price
confirmation, so size ends up on the coins the market validated. Exits are
mechanical: hard stop, half off at +18% with a profit-protection exit, time
stop, and an immediate exit on heavy creator selling. Tiny late probes keep
the round-trip guardrail pace if seed entries lag. No clock, no randomness,
no network: the same batch stream always yields the same orders.

Run: `node main.ts` (Node 22; the vendored SDK shim in `vendor/` speaks the
harness protocol over stdin/stdout).
