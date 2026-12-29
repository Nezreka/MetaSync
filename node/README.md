# MetaSync node

The program that runs alongside a user's SoulSync. Python + Flask, like
SoulSync itself. Design: [../DESIGN-NODE.md](../DESIGN-NODE.md).

## Run it (bare metal)

```bash
cd node
pip install -r requirements.txt
python3 run.py          # UI + scheduler
```

On Windows you can double-click `start.bat` in the main folder instead.
Settings and keys are kept in `node/data`; set `METASYNC_STATE_DIR` to keep
them somewhere else.

Open http://localhost:8790 — first run asks you to set an admin password.
Then connect your SoulSync and, optionally, join a pool. Other one-shot
commands: `python3 run.py preview|report|refresh`.

## Run it (Docker)

See `docker-compose.example.yml` — MetaSync sits next to SoulSync, its UI
on **8790** (SoulSync stays on 8008), state in its own volume.

## Connect SoulSync — two paths

MetaSync talks to SoulSync with SoulSync's URL + a SoulSync `sk_` API
key. SoulSync talks back to MetaSync with MetaSync's own local API key.
The local key is shown once in MetaSync's **SoulSync connection** area;
only its SHA-256 hash is stored.

1. **Manual copy-paste:** paste the SoulSync `sk_` key into MetaSync, and
   paste MetaSync's local key into SoulSync's MetaSync settings.
2. **One-click pairing:** SoulSync calls `POST /local/pair/request`,
   MetaSync shows the returned 6-digit code on its dashboard for a
   person to approve, then SoulSync calls `POST /local/pair/claim` with
   the same code and its `sk_` key. The claim returns MetaSync's local
   key exactly once. Codes are single-use and expire after 10 minutes.

Authenticated local endpoints (Bearer = MetaSync local key):

- `POST /local/handoff/pool-key` — SoulSync hands over `{pool_url,
  pool_api_key}`; MetaSync stores it and attempts the pool exchange.
- `GET /local/status` — connection, binding, token and report status.
- `POST /local/disconnect` — clear the stored pool key + access token.

## Pool authentication

The long-lived pool key is presented only to
`POST /v1/auth/exchange`, together with this node's Ed25519 request
signature (derived from its persistent root identity). Routine report,
index, playlist and whoami calls use the short-lived returned token plus
a fresh node signature. If the pool answers the exchange with **202**,
the node is waiting for binding approval in the portal and sends no
report. A pool URL must be HTTPS unless it is on this machine. Only a
pool on this machine that 404s the exchange is used in the clearly
labelled legacy direct-key development fallback; any other pool that
404s the exchange is an error, and the raw key is never sent to it.

## Defaults that matter

- **Dry run is ON** until you turn it off: the node computes the exact
  weekly report, shows it on the Payload preview page, and sends/syncs
  nothing.
- **The weekly report covers the last full ISO week** (Monday–Sunday,
  UTC) and goes out once, early on Monday at a per-node time within the
  first 6 hours, with a 6-hour back-off after a failed send. A report
  lists that week's events — never your library — and a week with more
  than 500 of one kind (a bulk import) is held back, not reported.
- **Drop signals and listening signals are OFF** until you turn them on
  (dashboard, or `METASYNC_SHARE_CHURN` / `METASYNC_SHARE_LISTENING`).
  With listening off, the node never reads your listening history.
  Track listening is a third, separate switch (`METASYNC_SHARE_LISTEN_TRACKS`),
  also off by default: with it off, the node never reads per-track
  listening either.
- Daily playlist refresh.
- User nodes only push their report and pull pool data; publishing the
  shared playlist data is reserved for the official MetaSync
  (see DESIGN-NODE.md §2 and §9).

## Tests

```bash
python3 -m unittest discover -s tests -v   # all against localhost mocks
```
