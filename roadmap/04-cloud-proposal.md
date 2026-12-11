# Proposal outline: running the tool online for the team

Planned as the last improvement, but this proposal can be written early.

## Where it is today
- Runs locally on David's Mac (Node, SQLite database, CLI).
- A Render version exists (citation-audit.onrender.com; render.yaml + Dockerfile in the tool folder).
- Local runs output CSVs; the hand-off deliverable is the Equisafe-style xlsx.

## Why put it online (the pitch)
- Anyone on the team (Katie, Ariel, Dianna, CMs) can run an audit without a developer.
- Citation lists come out the same way every time, faster than doing them by hand.
- Results are saved, so we can re-audit a client later and show what got fixed.
- Supports the new "we manage all your listings" offer (like Andy at Best Fence asked for).

## What we need
- **Hosting:** a paid tier so it doesn't sleep (the free tier takes ~30 seconds to wake up) and can run long audits.
- **Database that keeps its data:** a persistent disk for SQLite, or move to a hosted Postgres.
- **Google service account** so reports go straight to Google Sheets in a shared Drive folder.
- **API keys stored on the server** (Anthropic, ScraperAPI, SerpAPI, Google Places, plus Majestic if added), never in the browser.
- **Login / access control** so only Dotcom staff can use it.
- **Usage limits and a cost dashboard** so nobody burns through credits (the ScraperAPI key ran out mid-run on Best Fence).

## Monthly cost estimate (to fill in)
| Item | Estimate |
|---|---|
| Hosting | |
| Database | |
| Anthropic (about $0.10–$0.25 per client audit so far) | |
| ScraperAPI | |
| SerpAPI | |
| Google Places | |
| Majestic (optional) | |

## Who
- David: builds and maintains it.
- Katie and Ariel: requirements, testing, sign-off.
- Chris: approval for anything with server cost or security impact.
