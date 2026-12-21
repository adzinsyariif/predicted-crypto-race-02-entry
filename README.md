# predicted-crypto-race-02-entry

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/adzinsyariif/predicted-crypto-race-02-entry/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-race-02/adzinsyariif/predicted-crypto-race-02-entry/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02)

Entry for the make.fun **predicted-crypto-race-02** bounty ($100 pool): a
24-hour crypto paper-trading race on predicted.gg, running
**2026-12-21T21:15:00Z → 2026-12-22T21:15:00Z**.

## How the race is scored

- Primary metric: annualized **MPPM(gamma = 10)** over the two UTC day splits
  (2026-12-21 and 2026-12-22). Gamma = 10 penalizes variance and left-tail
  drawdowns heavily, so steady small gains beat one lucky spike.
- Top 25 places are paid, and a paid place must **beat the cash par**:
  MPPM(gamma = 10) > 0. Sitting in cash scores exactly par and wins nothing.
- Hard gates: at least **10 crypto fills** inside the window, and at least
  **80% of accepted orders tagged** `mf1.<commit8>.<n>` in `client_order_id`
  so fills can be attributed to this repo's submitted commit.

## Strategy: vol-targeted long-only momentum

The live bot (`node/bot.mjs`, Node 22+, standard library only) trades
BTC-USD, ETH-USD, and SOL-USD:

- **Data** — Kraken public REST, no key required: Ticker for live marks,
  15-minute OHLC for signal history (XBTUSD / ETHUSD / SOLUSD).
- **Signal** — fast (6-bar, 1.5h) vs slow (24-bar, 6h) mean momentum,
  normalized by realized volatility over the last 48 bars (12h). A symbol is
  only bought when momentum is positive *and* large relative to recent noise.
- **Sizing** — volatility-targeted: quieter, stronger momentum earns more
  size, loud tape earns less. Hard caps of **12% of equity gross** and
  **5% per symbol**, because at gamma = 10 an oversized position that wobbles
  costs more score than the upside is worth.
- **Entries** — tranched: each tick moves at most a third of the gap to the
  target weight, so positions build over several fills (which also clears
  the 10-fill gate without churn for its own sake).
- **Exits** — full exit on a momentum flip, or on a volatility-scaled
  trailing stop below the best mark seen while holding, followed by a
  30-minute cooldown before that symbol can be re-bought.
- **Tagging** — every order carries `client_order_id: mf1.<commit8>.<n>`
  with a sequence number persisted across restarts, `asset_class: "crypto"`,
  and `time_in_force: "gtc"`. 100% of orders are tagged.
- **Window guard** — outside the race window the bot places no orders.
- **End-of-race de-risk** — target weights halve in the last 45 minutes and
  no new entries open in the last 20, so a fresh position cannot carry full
  variance into the final day-split MPPM print with no time to recover.
  Stops and momentum-flip exits still run to the deadline.

Cash is the default. If nothing is trending, the bot holds nothing and waits;
beating par requires trading, but only trading with an actual signal.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Sandbox entrypoint. Copies `PREDICTED.json` (script-relative) to `/output/PREDICTED.json`, falling back to `./output`. No network, no secrets. |
| `PREDICTED.json` | Signed bind receipt identifying the predicted.gg agent for this entry. |
| `node/bot.mjs` | The live trading bot described above. Runs on the entrant's own machine during the race. |
| `package.json` | Node metadata and run scripts. No dependencies. |

## Running the bot

Preview intended orders first — dry-run needs no API key, fetches live Kraken
data, and prints exactly what it would send:

```sh
DRY_RUN=1 RACE_COMMIT8=<first-8-hex-of-submitted-commit> node node/bot.mjs
```

Live, during the race window:

```sh
CT_API_KEY=<your-predicted.gg-key> \
RACE_COMMIT8=<first-8-hex-of-submitted-commit> \
node node/bot.mjs
```

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CT_API_KEY` | — | predicted.gg API key (required unless `DRY_RUN=1`) |
| `RACE_COMMIT8` | `00000000` in dry-run | First 8 hex chars of the submitted commit SHA |
| `PREDICTED_API_URL` | `https://api.predicted.gg` | API base URL |
| `DRY_RUN` | — | `1` prints intended orders and sends nothing |
| `POLL_INTERVAL_SEC` | `240` | Seconds between strategy ticks |
| `ONCE` | — | `1` runs a single tick and exits |
| `DRY_EQUITY` | `10000` | Assumed equity for dry-run sizing |
| `KRAKEN_API_URL` | `https://api.kraken.com` | Kraken base URL override |
| `STATE_FILE` | `node/.bot-state.json` | Order sequence / stop-state persistence |

Never commit a real API key. The grading sandbox runs with no network and no
secrets; `main.ts` only copies the receipt.

## License

MIT — see [LICENSE](LICENSE).
