# Crypto Paper Trading Tracker (with free GitHub backend)

Pages: `index.html` (live trades) and `history.html` (closed trades + stats).
Backend: GitHub Actions runs `scripts/monitor.mjs` every ~5 minutes, checks open trades against Delta Exchange
candles and commits results to `data/trades.json`. No server and no cost (public repo).

## Setup
1. Create a **public** GitHub repo and upload everything in this folder (keep `.github/`, `data/`, `scripts/`).
2. Settings -> Pages -> Deploy from a branch -> `main` / root.
3. Settings -> Actions -> General -> Workflow permissions -> **Read and write**.
4. Create a fine-grained token: GitHub -> Settings -> Developer settings -> Fine-grained tokens ->
   only this repo; permissions **Contents: Read and write** and **Actions: Read and write**.
5. Open your Pages site -> "Backend settings": enter `owner/repo`, branch, token -> Save.
   Trades are now stored in the repo and monitored 24/7. Without the settings it runs in local (browser-only) mode.

## Notes
- Region: set `DELTA_REGION` in `.github/workflows/monitor.yml` (`india` or `global`), and the dropdown on the site.
- Data in a public repo is public. Keep the token private; never commit it.
- GitHub may pause scheduled workflows after 60 days of no repo activity; re-enable in the Actions tab.
- Scheduled runs can be delayed by a few minutes at busy times. Candles are used, so no hit is missed.
- If SL and a target fall in the same candle, SL is assumed first. Fees/funding are not included.
