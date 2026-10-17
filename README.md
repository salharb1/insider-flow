# InsiderFlow

A mobile-first dashboard of **SEC Form 4 insider trades** in **liquid US stocks (1M+ shares/day)**.
It flags cluster buying and C-Suite or Board purchases, scores net insider sentiment over 7, 30 and 90 days,
and opens an interactive TradingView Lightweight Chart with insider buy/sell markers when you tap a stock.

GitHub Actions rebuilds the data **every day at 12:00 UTC (3:00 PM Saudi time)** and publishes it to GitHub Pages.
No server, database or API keys are needed.

---

## Repository layout

```
insider-flow/
├── index.html                    # the whole app: Tailwind + Lightweight Charts, vanilla JS
├── scripts/
│   ├── update-data.mjs           # data pipeline (Node 20+, zero dependencies)
│   └── serve.mjs                 # local preview server
├── .github/workflows/update.yml  # daily 12:00 UTC refresh + Pages deploy
├── .gitignore                    # data/ is generated, never committed
└── README.md
```

Generated at build time (not committed):

```
data/
├── dashboard.json        # tickers (price, % change, volume, 30D avg) + every insider P/S trade, 90 days
├── prices/<TICKER>.json  # 1 year of daily OHLCV bars for the chart
└── db.json.gz            # pipeline state (processed filings), reused by the next run
```

## How the data is built

1. **SEC EDGAR daily form indexes** list every Form 4 filed. The script keeps filings whose issuer is listed on NYSE, Nasdaq or CBOE (`company_tickers_exchange.json`).
2. A single **Nasdaq screener** call gives today's volume for every listed stock. It works as a loose pre-filter so the script doesn't download Form 4s for thinly traded names.
3. Each remaining Form 4 is downloaded (at no more than 8 requests/s, within SEC's fair-access limit) and parsed. The script keeps **open-market purchases (code P)** and **sales (code S)** only, and skips grants, option exercises and tax withholding. The many partial fills in one filing are merged into a single action. The parsed fields are role (CEO, CFO, COO, President, C-Suite, Director, 10% Owner), 10b5-1 plan flag, shares, average price, value and shares owned after the trade.
4. **Yahoo Finance daily bars** (1 year) supply price, daily % change, last-session volume and the 30-day average volume. A stock stays only if its last-session volume **or** its 30-day average is at least **1,000,000 shares**.
5. Processed filings are remembered between runs in the Actions cache, with the published `db.json.gz` as a fallback. A normal daily run only downloads the newest filings and takes 1–3 minutes. The first run back-fills 90 days and takes about 45 minutes.

### Insider Sentiment Score (−100 … +100)

```
score = 100 × (weighted buys − weighted sells) / (weighted buys + weighted sells)
```

- Buys are weighted by role: CEO 1.5, CFO 1.4, other C-Suite 1.3, Director 1.2, Officer and 10% Owner 1.0.
- Sales count at 0.5, and pre-scheduled **10b5-1 plan** sales at 0.25, because routine selling carries less signal than buying.
- **Cluster buying** means 3 or more different insiders bought during the selected period.

## Dashboard features

- **Table** on desktop and **cards** on phones and tablets. Each row shows ticker and company, price, daily % change, volume, 30-day average volume, the most recent insider action (buy/sell, shares, value), insider and role, trade date, filing date, net insider $ and score.
- **Filters:** search, period (7D/30D/90D), Buys/Sells/Net buyers, insider title, minimum trade value, minimum volume (1M–25M) on either a daily or 30-day-average basis, plus signal chips (cluster, C-Suite buy, Board buy, exclude 10b5-1 sales). Filters are remembered on the device.
- **Chart:** tap any stock to open a candlestick + volume chart with buy/sell markers (1M/3M/6M/1Y). On a phone it opens as a full-screen sheet and the Back button closes it. Each trade links to its SEC filing. Charts can be deep-linked, e.g. `…/insider-flow/#PEP`.

---

## Deploy to GitHub Pages (step by step)

You need a GitHub account and [Git](https://git-scm.com/) installed. The [GitHub CLI](https://cli.github.com/) (`gh`) is optional but quicker.

### 1. Create the repository and push

With the GitHub CLI, run this from inside the `insider-flow` folder:

```bash
git init -b main
git add .
git commit -m "InsiderFlow dashboard"
gh repo create insider-flow --public --source . --push
```

Without the CLI: create an empty **public** repository called `insider-flow` on github.com, then:

```bash
git init -b main
git add .
git commit -m "InsiderFlow dashboard"
git remote add origin https://github.com/<your-username>/insider-flow.git
git push -u origin main
```

> GitHub Pages is free for public repositories. A private repository needs a paid plan to use Pages.

### 2. Turn on GitHub Pages (source: GitHub Actions)

Go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.

Or from the terminal:

```bash
gh api -X POST repos/{owner}/insider-flow/pages -f build_type=workflow
```

### 3. (Recommended) Set your SEC contact

SEC asks automated clients to identify themselves. Go to **Settings → Secrets and variables → Actions → Variables → New repository variable** and add:

| Name | Value |
|---|---|
| `SEC_USER_AGENT` | `Your Name your-email@example.com` |

Or from the terminal:

```bash
gh variable set SEC_USER_AGENT --body "Your Name your-email@example.com"
```

### 4. Run the first build

Open **Actions → Update insider data → Run workflow**. The first run back-fills 90 days of filings, which takes about 45 minutes. Later runs take a few minutes.

Or from the terminal:

```bash
gh workflow run update.yml
```

### 5. Open it on your phone

Your site will be at **`https://<your-username>.github.io/insider-flow/`**.

- **iPhone (Safari):** Share → **Add to Home Screen**, and it opens full-screen like an app.
- **Android (Chrome):** ⋮ menu → **Add to Home screen**.

---

## The daily schedule

`.github/workflows/update.yml` runs on:

| Trigger | When |
|---|---|
| `schedule: '0 12 * * *'` | every day 12:00 UTC = **3:00 PM Saudi time** (Saudi Arabia has no daylight saving, so this never shifts) |
| `workflow_dispatch` | manual "Run workflow" button; tick **full_backfill** to rebuild 90 days from scratch |
| `push` to `main` | whenever `index.html`, `scripts/` or the workflow changes |

Notes:

- GitHub can start scheduled jobs **5–30 minutes late** at busy times, which is normal.
- At 3 PM Saudi time the US market hasn't opened yet (it opens at 4:30 PM AST). Prices are therefore the **previous session's close**, and the filings include everything SEC published up to the previous evening.
- GitHub pauses cron workflows after 60 days with no commits. The `keepalive` job adds an empty commit when needed, so the schedule keeps running.

## Run locally

Requires Node.js 20 or newer.

```bash
node scripts/update-data.mjs
```

```bash
node scripts/serve.mjs
```

Then open http://localhost:8765. For a quick test, `WINDOW_DAYS=7 MAX_FILINGS=500 node scripts/update-data.mjs` builds a small sample in about 1 minute.

| Env var | Default | Purpose |
|---|---|---|
| `SEC_USER_AGENT` | built-in | your name + email for SEC |
| `MIN_VOLUME` | `1000000` | liquidity threshold (shares) |
| `WINDOW_DAYS` | `92` | days of insider history kept |
| `LOOKBACK_DAYS` | `7` | days of SEC index rescanned on incremental runs |
| `FULL_BACKFILL` | `0` | `1` ignores the saved state |

## Limitations

- Form 4s are due within 2 business days of a trade, so the newest trades appear 1–2 days after they happen.
- Amended filings (Form 4/A) are ignored.
- Yahoo Finance's chart endpoint is unofficial. If it fails for a ticker, that ticker is left out for the day.
- This is for information only, not investment advice.
