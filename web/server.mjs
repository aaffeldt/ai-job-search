#!/usr/bin/env node
// Skills-based Job Search — local web interface.
//
// A zero-dependency Node server that serves the UI and drives the repo's
// installed job-portal search CLIs (.agents/skills/<portal>-search) from the
// browser. You pick your skills + filters, it runs each selected portal's
// `search` command, then aggregates and de-duplicates the results.
//
//   node web/server.mjs           # http://localhost:4319
//   PORT=8080 node web/server.mjs
//
// Personal use only — the underlying portal CLIs read public job pages; keep
// volume low and respect each portal's terms of service.

import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join, extname } from "node:path"

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, "..")
const SKILLS_DIR = join(REPO_ROOT, ".agents", "skills")
const PORT = Number(process.env.PORT) || 4319
const PER_PORTAL_TIMEOUT_MS = 30_000

// ---------------------------------------------------------------------------
// Portal adapters. Each installed <portal>-search CLI exposes a `search`
// subcommand with `--format json` that prints `{ meta, results: [...] }`.
// Field names differ per portal, so each adapter knows how to (a) build the
// argv for a normalized request and (b) normalize a raw result row.
// ---------------------------------------------------------------------------

const str = (v) => (v == null ? "" : String(v))

/** A normalized request shared by all portals. */
// { query, skills[], location, jobage, remote, limit }

const PORTALS = {
  linkedin: {
    dir: "linkedin-search",
    label: "LinkedIn",
    scope: "Global",
    note: "Needs a location (defaults to Remote).",
    build: (o) => [
      "search",
      ...(o.query ? ["--query", o.query] : []),
      "--location", o.location || "Remote",
      ...(o.jobage ? ["--jobage", str(o.jobage)] : []),
      ...(o.remote ? ["--remote", o.remote] : []),
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.company,
      location: r.location,
      date: r.date,
      url: r.url,
    }),
  },

  freehire: {
    dir: "freehire-search",
    label: "Freehire",
    scope: "Global · tech",
    note: "Matches your skills as structured facets.",
    build: (o) => [
      "search",
      ...(o.query ? ["--query", o.query] : []),
      ...(o.skills?.length ? ["--skill", o.skills.join(",")] : []),
      ...(o.remote ? ["--remote", o.remote] : []),
      ...(o.jobage ? ["--jobage", str(o.jobage)] : []),
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.company,
      location: r.location,
      date: r.date,
      url: r.url,
    }),
  },

  jobindex: {
    dir: "jobindex-search",
    label: "Jobindex",
    scope: "Denmark",
    build: (o) => [
      "search",
      "--query", o.query || o.skills?.join(" ") || "",
      ...(o.jobage ? ["--jobage", str(o.jobage)] : []),
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.company,
      location: r.location,
      date: r.date,
      url: r.url,
    }),
  },

  jobnet: {
    dir: "jobnet-search",
    label: "Jobnet",
    scope: "Denmark · gov",
    build: (o) => [
      "search",
      "--search-string", o.query || o.skills?.join(" ") || "",
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.hiringOrgName,
      location: r.municipality,
      date: r.publicationDate,
      url: r.jobAdId
        ? `https://job.jobnet.dk/CV/FindWork/Details/${r.jobAdId}`
        : null,
    }),
  },

  jobbank: {
    dir: "jobbank-search",
    label: "Jobbank",
    scope: "Denmark · academic",
    build: (o) => [
      "search",
      "--key", o.query || o.skills?.join(" ") || "",
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.company,
      location: r.location,
      date: r.posted,
      url: r.url,
    }),
  },

  jobdanmark: {
    dir: "jobdanmark-search",
    label: "JobDanmark",
    scope: "Denmark",
    build: (o) => [
      "search",
      "--text", o.query || o.skills?.join(" ") || "",
      "--limit", str(o.limit),
      "--format", "json",
    ],
    normalize: (r) => ({
      title: r.title,
      company: r.companyName,
      location: r.companyAddress,
      date: r.publishedDate,
      url: r.url,
    }),
  },
}

/** Which adapters are actually installed in this clone. */
function installedPortals() {
  return Object.entries(PORTALS)
    .filter(([, p]) => existsSync(join(SKILLS_DIR, p.dir, "cli", "src", "cli.ts")))
    .map(([id, p]) => ({
      id,
      label: p.label,
      scope: p.scope,
      note: p.note || "",
    }))
}

/** Pull "Technical Skills" out of CLAUDE.md, dropping unfilled placeholders. */
async function profileSkills() {
  try {
    const md = await readFile(join(REPO_ROOT, "CLAUDE.md"), "utf8")
    const lines = md.split("\n")
    const skills = new Set()
    for (const line of lines) {
      const m = line.match(/^\s*-\s*\*\*(Primary|Secondary|Domain|Software)[^:]*:\*\*\s*(.+)$/i)
      if (!m) continue
      for (const part of m[2].split(/[,;]/)) {
        const s = part.trim().replace(/\.$/, "")
        // Skip unfilled template placeholders like [YOUR_PRIMARY_SKILLS].
        if (!s || /\[[A-Z_]+\]/.test(s) || /^\[.*\]$/.test(s)) continue
        skills.add(s)
      }
    }
    return [...skills]
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Running a portal search
// ---------------------------------------------------------------------------

function runPortal(id, req) {
  const portal = PORTALS[id]
  const cliPath = join(".agents", "skills", portal.dir, "cli", "src", "cli.ts")
  const argv = portal.build(req)
  const cmd = `bun run ${cliPath} ${argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`

  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let done = false
    const finish = (patch) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ id, label: portal.label, cmd, results: [], error: null, ...patch })
    }

    const child = spawn("bun", ["run", cliPath, ...argv], {
      cwd: REPO_ROOT,
      env: process.env,
    })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ error: `Timed out after ${PER_PORTAL_TIMEOUT_MS / 1000}s` })
    }, PER_PORTAL_TIMEOUT_MS)

    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("error", (e) => finish({ error: e.message }))
    child.on("close", (code) => {
      if (done) return
      let parsed
      try {
        parsed = JSON.parse(stdout)
      } catch {
        return finish({
          error: firstError(stderr) || `Non-JSON output (exit ${code})`,
        })
      }
      const rows = Array.isArray(parsed) ? parsed : parsed.results || []
      const results = rows
        .map((r) => portal.normalize(r))
        .map((r) => ({
          source: portal.label,
          sourceId: id,
          title: str(r.title).trim(),
          company: str(r.company).trim() || null,
          location: str(r.location).trim() || null,
          date: r.date || null,
          url: r.url || null,
        }))
        .filter((r) => r.title)
      finish({ results, error: code === 0 || results.length ? null : firstError(stderr) })
    })
  })
}

function firstError(stderr) {
  const line = stderr.split("\n").find((l) => l.trim())
  if (!line) return null
  try {
    const j = JSON.parse(line)
    return j.error || line
  } catch {
    return line.slice(0, 200)
  }
}

/** De-duplicate across portals by URL, else by title+company. */
function dedupe(results) {
  const seen = new Map()
  for (const r of results) {
    const key = (r.url || `${r.title}::${r.company}`).toLowerCase()
    if (!seen.has(key)) seen.set(key, r)
  }
  return [...seen.values()]
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString("utf8")
  return raw ? JSON.parse(raw) : {}
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`)

    if (req.method === "GET" && url.pathname === "/api/config") {
      return sendJSON(res, 200, {
        portals: installedPortals(),
        skills: await profileSkills(),
      })
    }

    if (req.method === "POST" && url.pathname === "/api/search") {
      const body = await readBody(req)
      const skills = Array.isArray(body.skills)
        ? body.skills.map((s) => str(s).trim()).filter(Boolean)
        : []
      const requested = Array.isArray(body.portals) ? body.portals : []
      const chosen = requested.filter((id) => PORTALS[id] && installedPortals().some((p) => p.id === id))
      if (!chosen.length) return sendJSON(res, 400, { error: "Select at least one installed portal." })
      if (!skills.length && !str(body.query).trim())
        return sendJSON(res, 400, { error: "Add at least one skill or a keyword query." })

      const req0 = {
        query: str(body.query).trim() || skills.join(" OR "),
        skills,
        location: str(body.location).trim(),
        jobage: body.jobage ? Number(body.jobage) : null,
        remote: ["remote", "hybrid", "onsite"].includes(body.remote) ? body.remote : null,
        limit: Math.min(Math.max(Number(body.limit) || 25, 1), 100),
      }

      const portalResults = await Promise.all(chosen.map((id) => runPortal(id, req0)))
      const all = portalResults.flatMap((p) => p.results)
      const merged = dedupe(all)

      return sendJSON(res, 200, {
        query: req0,
        portals: portalResults.map(({ id, label, cmd, error, results }) => ({
          id, label, cmd, error, count: results.length,
        })),
        total: all.length,
        deduped: merged.length,
        results: merged,
      })
    }

    // Static files.
    let file = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "")
    if (file.includes("..")) return sendJSON(res, 400, { error: "bad path" })
    const path = join(__dirname, file)
    try {
      const data = await readFile(path)
      res.writeHead(200, { "Content-Type": MIME[extname(path)] || "application/octet-stream" })
      res.end(data)
    } catch {
      sendJSON(res, 404, { error: "not found" })
    }
  } catch (e) {
    sendJSON(res, 500, { error: e instanceof Error ? e.message : String(e) })
  }
})

server.listen(PORT, () => {
  const portals = installedPortals()
  console.log(`\n  Skills-based Job Search  →  http://localhost:${PORT}`)
  console.log(`  Installed portals: ${portals.map((p) => p.label).join(", ") || "(none found)"}\n`)
})
