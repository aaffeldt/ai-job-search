# Skills-based Job Search — web interface

A small local web app for **building a job search out of your skills** and running it
across every job portal installed in this repo (`.agents/skills/*-search`) at once.

You pick your skills, set a few filters, choose which portals to hit, and the app runs
each portal's `search` CLI, then aggregates and de-duplicates the results into one list.

A two-column layout: on the left, a skills chip input plus location / workplace / recency /
result-count filters and a checklist of portals; on the right, the aggregated results with a
per-portal status row.

## Run it

Requires [`bun`](https://bun.sh) (used by the portal CLIs) and Node.js — both already
required by this repo.

```bash
node web/server.mjs
# → http://localhost:4319
```

Change the port with `PORT=8080 node web/server.mjs`.

Then open the URL, add a few skills (press Enter after each), tweak the filters, and hit
**Search jobs**.

## How it works

```
browser  ──POST /api/search──►  server.mjs  ──spawns──►  bun run .agents/skills/<portal>/cli/src/cli.ts search … --format json
   ▲                                │
   └────── aggregated + deduped ◄───┘
```

- **`server.mjs`** — a zero-dependency Node server. It serves the UI and exposes two
  endpoints:
  - `GET /api/config` — the installed portals and any skills found in `CLAUDE.md`.
  - `POST /api/search` — runs the selected portals and returns normalized, de-duplicated
    results plus a per-portal status (count, error, and the exact command it ran).
- **Portal adapters** live at the top of `server.mjs`. Each one knows how to turn a
  normalized request into that portal's CLI flags and how to normalize its result rows
  (portals disagree on field names — `company` vs `hiringOrgName` vs `companyName`, etc.).
- Only portals actually present in `.agents/skills/` are offered. Add a new portal with
  `/add-portal` and it shows up automatically once its adapter is registered.

## Query building

- Each **skill** becomes a search keyword. The default query is `skill OR skill OR …`
  (override it under *Advanced: keyword override*).
- **Freehire** additionally receives your skills as structured `--skill` facets.
- **LinkedIn** uses the **Location** field (defaults to `Remote`); the Danish portals
  (Jobindex, Jobnet, Jobbank, JobDanmark) are national and ignore it.
- **Posted within**, **Workplace**, and **Per portal** map to each CLI's recency,
  workplace-type, and result-limit flags where supported.

## Registering a new portal

When you add a portal search skill, add a matching entry to the `PORTALS` map in
`server.mjs`:

```js
myportal: {
  dir: "myportal-search",      // folder under .agents/skills/
  label: "MyPortal",
  scope: "Country",
  build: (o) => ["search", "--query", o.query, "--limit", String(o.limit), "--format", "json"],
  normalize: (r) => ({ title: r.title, company: r.company, location: r.location, date: r.date, url: r.url }),
},
```

## Notes

- **Personal use only.** The underlying CLIs read public job pages; keep volume low and
  respect each portal's terms of service.
- Each portal runs independently with a 30s timeout — one portal failing (rate limit,
  network) never blocks the others; its badge just shows *failed* and hovering it reveals
  why plus the exact command that ran.
