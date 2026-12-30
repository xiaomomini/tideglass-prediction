# tideglass-prediction

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/xiaomomini/tideglass-prediction/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/xiaomomini/tideglass-prediction/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

**Tideglass Calibration** is a calm favourite-side prediction market bot for predicted.gg's seven-day paper-trading race (`predicted-predictions-week-01`, $100 in USDC over 25 paid places). It scans open Polymarket binary contracts listed by predicted.gg, buys the near-certain side (YES or NO at 0.92 to 0.99) on many uncorrelated events in small tickets, holds to settlement, and cuts a position only when its mark craters. Every order is a `prediction` contract order tagged `mf1.<commit8>.<n>`; per-event exposure is capped at 5% of equity, total invested at 85%, and one order at 24% (the venue refuses anything over 25%). A daily drawdown brake (0.6%) and a daily profit lock (1.0%) pause new entries for the rest of the UTC day, and entries stop 30 minutes before the race deadline. Because MPPM(gamma=10) punishes variance steeply, the bot prefers tight books, deep liquidity and tiny edges compounded across many names over any single big bet. The sandbox entrypoint `main.ts` copies `PREDICTED.json` to `/output/PREDICTED.json`; the live bot (`node/bot.mjs`) runs outside the sandbox on our own server against https://api.predicted.gg.

## Run it

```sh
# sandbox entrypoint (offline; copies PREDICTED.json to /output/PREDICTED.json)
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts

# live bot (never commit the key)
CT_API_KEY=<secret> RACE_COMMIT8=<commit8> STATE_DIR=~/.local/state/tideglass-prediction node node/bot.mjs
```

Optional live settings: `PREDICTED_API_URL`, `TICK_SEC` (default 120), `ONCE=1`, `DRY_RUN=1`, `RACE_END`, `EDGE_MIN_ASK` (0.92), `EDGE_MIN_ASK_MAX` (0.99), `MAX_SPREAD` (0.02), `MIN_LIQUIDITY` (5000), `MAX_EVENT_FRAC` (0.05), `MAX_EVENTS` (24), `MAX_INVESTED_FRAC` (0.85), `FIRST_BUY_FRAC` (0.02), `TICKET_FRAC` (0.005), `MAX_ORDER_FRAC` (0.24), `STOP_LOSS_MARK` (0.85), `MAX_DAILY_DD` (0.006), `DAILY_TARGET` (0.01), `NO_ENTRY_MIN` (30), `CLOSE_OUT_MIN` (10).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
