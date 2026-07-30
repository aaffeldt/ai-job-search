"use strict"

const $ = (sel) => document.querySelector(sel)
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props)
  for (const k of kids) n.append(k)
  return n
}

const state = {
  skills: [],
  portals: [], // installed portal metadata
}

// ---- skills as chips -------------------------------------------------------

function renderSkills() {
  const box = $("#skills")
  box.textContent = ""
  for (const skill of state.skills) {
    const remove = el("button", { type: "button", title: "Remove", textContent: "×" })
    remove.addEventListener("click", () => {
      state.skills = state.skills.filter((s) => s !== skill)
      renderSkills()
    })
    box.append(el("span", { className: "chip", role: "listitem" }, skill, remove))
  }
}

function addSkill(raw) {
  const skill = raw.trim().replace(/,+$/, "")
  if (!skill) return
  const exists = state.skills.some((s) => s.toLowerCase() === skill.toLowerCase())
  if (!exists) state.skills.push(skill)
  renderSkills()
}

function wireSkillInput() {
  const input = $("#skill-input")
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault()
      addSkill(input.value)
      input.value = ""
    } else if (e.key === "Backspace" && !input.value && state.skills.length) {
      state.skills.pop()
      renderSkills()
    }
  })
  // Committing on blur so a half-typed skill isn't silently dropped.
  input.addEventListener("blur", () => {
    if (input.value.trim()) {
      addSkill(input.value)
      input.value = ""
    }
  })
}

function renderSuggestions(skills) {
  const box = $("#skill-suggestions")
  box.textContent = ""
  if (!skills.length) return
  box.append(el("span", { className: "hint", style: "width:100%;margin:0", textContent: "From your profile:" }))
  for (const s of skills) {
    const b = el("button", { type: "button", className: "sug", textContent: "+ " + s })
    b.addEventListener("click", () => addSkill(s))
    box.append(b)
  }
}

// ---- portals ---------------------------------------------------------------

function renderPortals() {
  const box = $("#portals")
  box.textContent = ""
  if (!state.portals.length) {
    box.append(el("p", { className: "hint", textContent: "No portal search skills found in .agents/skills/." }))
    return
  }
  for (const p of state.portals) {
    const cb = el("input", { type: "checkbox", value: p.id, checked: true })
    const label = el(
      "label",
      { className: "portal-opt", title: p.note || "" },
      cb,
      el("span", { className: "p-name", textContent: p.label }),
      el("span", { className: "p-scope", textContent: p.scope || "" }),
    )
    box.append(label)
  }
}

function selectedPortals() {
  return [...document.querySelectorAll("#portals input:checked")].map((c) => c.value)
}

// ---- search ----------------------------------------------------------------

function fmtDate(d) {
  if (!d) return ""
  const dt = new Date(d)
  if (isNaN(dt)) return d
  return dt.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
}

function renderResults(data) {
  // per-portal summary badges
  const summary = $("#portal-summary")
  summary.textContent = ""
  for (const p of data.portals) {
    const badge = el("span", { className: "badge " + (p.error ? "err" : "ok") })
    badge.title = p.cmd + (p.error ? "\n\n" + p.error : "")
    badge.append(el("b", { textContent: p.label }), " ", p.error ? "failed" : `${p.count}`)
    summary.append(badge)
  }

  const list = $("#results")
  list.textContent = ""
  if (!data.results.length) {
    $("#status").textContent = "No matching jobs. Try broadening your skills or removing filters."
    return
  }
  const dropped = data.total - data.deduped
  $("#status").innerHTML =
    `<strong>${data.deduped}</strong> job${data.deduped === 1 ? "" : "s"} found` +
    (dropped > 0 ? ` <span style="color:var(--muted)">(${dropped} duplicate${dropped === 1 ? "" : "s"} merged)</span>` : "")

  for (const r of data.results) {
    const title = r.url
      ? el("a", { className: "title", href: r.url, target: "_blank", rel: "noopener noreferrer", textContent: r.title })
      : el("span", { className: "title", textContent: r.title })
    const metaBits = [r.company, r.location, fmtDate(r.date)].filter(Boolean).join("  ·  ")
    list.append(
      el(
        "article",
        { className: "card" },
        title,
        el("div", { className: "meta", textContent: metaBits }),
        el("div", { className: "row2" }, el("span", { className: "src", textContent: r.source })),
      ),
    )
  }
}

async function runSearch(e) {
  e.preventDefault()
  // commit any half-typed skill
  const input = $("#skill-input")
  if (input.value.trim()) { addSkill(input.value); input.value = "" }

  const portals = selectedPortals()
  const status = $("#status")
  status.classList.remove("error")

  if (!portals.length) {
    status.classList.add("error")
    status.textContent = "Select at least one portal."
    return
  }
  if (!state.skills.length && !$("#query").value.trim()) {
    status.classList.add("error")
    status.textContent = "Add at least one skill (or a keyword override)."
    return
  }

  const body = {
    skills: state.skills,
    query: $("#query").value.trim(),
    location: $("#location").value.trim(),
    remote: $("#remote").value,
    jobage: $("#jobage").value,
    limit: $("#limit").value,
    portals,
  }

  const btn = $("#submit")
  btn.disabled = true
  btn.textContent = "Searching…"
  $("#portal-summary").textContent = ""
  $("#results").textContent = ""
  status.innerHTML = `<span class="spinner"></span>Searching ${portals.length} portal${portals.length === 1 ? "" : "s"}…`

  try {
    const res = await fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || "Search failed")
    renderResults(data)
  } catch (err) {
    status.classList.add("error")
    status.textContent = "Error: " + err.message
  } finally {
    btn.disabled = false
    btn.textContent = "Search jobs"
  }
}

// ---- boot ------------------------------------------------------------------

async function init() {
  wireSkillInput()
  $("#search-form").addEventListener("submit", runSearch)
  try {
    const res = await fetch("/api/config")
    const cfg = await res.json()
    state.portals = cfg.portals || []
    renderPortals()
    renderSuggestions(cfg.skills || [])
  } catch {
    $("#status").textContent = "Could not reach the server. Is `node web/server.mjs` running?"
  }
  renderSkills()
}

init()
