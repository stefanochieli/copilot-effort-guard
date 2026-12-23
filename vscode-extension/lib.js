'use strict'
// Pure logic of the status bar item (no vscode import, so it is testable with node --test).
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

function copilotHome(setting, env = process.env) {
  return setting || env.COPILOT_HOME || path.join(os.homedir(), '.copilot')
}

// Parsed state.json files by path, reused while mtime and size do not change: the
// panel refreshes every 2 s and most files are untouched between two refreshes.
const stateCache = new Map()

function readState(file, cache = stateCache) {
  let st
  try {
    st = fs.statSync(file)
  } catch {
    cache.delete(file)
    return null
  }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.state
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (!state || typeof state !== 'object') return null
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, state })
    return state
  } catch {
    return hit?.state ?? null // half-written file: keep the last good copy
  }
}

// Reads every ~/.copilot/effort-guard/state/<hash>/state.json written by the hooks
// (per-user install) plus <folder>/.effort-guard/state.json of the given workspace
// folders (per-repo install, `node scripts/install.mjs <repo>`).
function readProjects(home, folders = [], cache = stateCache) {
  const root = path.join(home, 'effort-guard', 'state')
  const dirs = []
  try {
    for (const d of fs.readdirSync(root)) dirs.push(path.join(root, d))
  } catch {}
  for (const f of folders) dirs.push(path.join(f, '.effort-guard'))
  const out = []
  for (const dir of dirs) {
    const state = readState(path.join(dir, 'state.json'), cache)
    if (state) out.push({ dir, state: state.cwd ? state : { ...state, cwd: path.dirname(dir) } })
  }
  return out
}

function norm(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:/i.test(s) || p?.includes?.('\\') ? s.toLowerCase() : s
}

function isInside(cwd, folder) {
  const c = norm(cwd)
  const f = norm(folder)
  return c === f || c.startsWith(f + '/')
}

// State of the open workspace: the most recently used project whose cwd is the
// workspace folder or a subfolder of it (the CLI may be started in a subfolder).
function findState(projects, folders) {
  const matches = projects.filter(p => p.state.cwd && folders.some(f => isInside(p.state.cwd, f)))
  matches.sort((a, b) => String(b.state.updated ?? '').localeCompare(String(a.state.updated ?? '')))
  return matches[0] ?? null
}

// Starts the evaluation again for one project folder (same effect as `effort-guard reset`).
function resetProject(dir, now = new Date()) {
  const file = path.join(dir, 'state.json')
  // Read and written under the hooks' lock: an event recorded meanwhile is not lost.
  return withStateLock(file, () => {
    const state = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    // The open turn keeps who runs it (session, agent, plan): the row it becomes at the
    // next prompt still names its session. `ended`: with no new event it logs no row.
    const identity = turn => Object.fromEntries(['session', 'agent', 'plan', 'episode', 'gapMin'].filter(k => turn?.[k] != null).map(k => [k, turn[k]]))
    const next = {
      ...state,
      turn: { struggled: false, reason: null, command: null, ...identity(state.turn), ended: true },
      streak: 0,
      calm: 0,
      pendingWarning: null,
      pendingRerun: null,
      started: true,
      resetAt: now.toISOString(),
    }
    if (state.lanes && typeof state.lanes === 'object') {
      next.lanes = Object.fromEntries(Object.entries(state.lanes).map(([k, v]) => [k, { ...v, turn: { struggled: false, reason: null, command: null, ...identity(v?.turn), ended: true }, streak: 0, calm: 0, pendingWarning: null, pendingRerun: null, started: true }]))
    }
    // Temporary file + rename: the hooks never read a half-written state.
    writeStateAtomic(file, next)
    return next
  })
}

// --- Hooks installed by the extension -------------------------------------------------

// -1, 0 or 1 for two x.y.z versions.
function compareVersions(a, b) {
  const x = String(a).split('.').map(Number)
  const y = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1
  return 0
}

// Are the hooks installed (per user, or per repo in one of the folders), and is the
// per-user copy older than the one bundled with this extension (version `version`)?
// `autoUpdate`: safe to overwrite without asking, i.e. the copy comes from an older
// release (or from one that did not record its version). Same version with different
// code is a local build: only offered. A newer copy is left alone.
function hooksStatus(home, bundledSrc, folders = [], version) {
  const userFile = path.join(home, 'hooks', 'effort-guard.json')
  const user = fs.existsSync(userFile)
  const repo = folders.some(f => fs.existsSync(path.join(f, '.github', 'hooks', 'effort-guard.json')))
  let outdated = false
  if (user && bundledSrc) {
    // Every bundled module, not only the entry point: a release can change detect.mjs
    // alone. Line endings are ignored (a copy made from a Windows clone has CRLF).
    const text = f => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
    let modules = []
    try {
      modules = fs.readdirSync(bundledSrc).filter(f => f.endsWith('.mjs'))
    } catch {}
    outdated = modules.some(f => {
      try {
        return text(path.join(home, 'effort-guard', f)) !== text(path.join(bundledSrc, f))
      } catch {
        return true
      }
    })
  }
  let installed
  try {
    installed = JSON.parse(fs.readFileSync(path.join(home, 'effort-guard', 'package.json'), 'utf8')).version
  } catch {}
  const age = installed && version ? compareVersions(installed, version) : null
  if (age === 1) outdated = false
  const autoUpdate = outdated && !!version && (age === null || age === -1)
  return { installed: user || repo, user, repo, outdated, autoUpdate }
}

// --- Payload capture (what the hooks write with EFFORT_GUARD_DEBUG=1) -----------------

// A flag file next to the hooks: the hooks check it on every event, so switching the
// capture on needs no restart of VS Code (an environment variable would).
const CAPTURE_FLAG = 'debug-capture'

function captureFlag(home) {
  return path.join(home, 'effort-guard', CAPTURE_FLAG)
}

// Same limit as the hooks: a flag older than this is removed and the capture is off.
const CAPTURE_HOURS = 24

// When the running capture stops (ms since epoch), or null when it is off.
function captureExpiry(home, now = Date.now()) {
  const file = captureFlag(home)
  try {
    const until = fs.statSync(file).mtimeMs + CAPTURE_HOURS * 3600000
    if (now < until) return until
    fs.rmSync(file, { force: true })
  } catch {}
  return null
}

function captureOn(home, now = Date.now()) {
  return captureExpiry(home, now) !== null
}

function setCapture(home, on) {
  const file = captureFlag(home)
  if (on) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `Payload capture is on: it stops by itself after ${CAPTURE_HOURS} hours, or delete this file (or use the extension button).\n`)
  } else {
    fs.rmSync(file, { force: true })
  }
  return on
}

// How to get the value-free summary of the captured payloads of one project: the hook
// script itself (`effort-guard payloads`), from the installed copy or the bundled one.
function payloadSummaryCommand(home, bundledSrc, stateDir) {
  const installed = path.join(home, 'effort-guard', 'effort-guard.mjs')
  const bundled = bundledSrc ? path.join(bundledSrc, 'effort-guard.mjs') : null
  const script = fs.existsSync(installed) ? installed : bundled && fs.existsSync(bundled) ? bundled : null
  return script ? { script, args: [script, 'payloads'], env: { EFFORT_GUARD_DIR: stateDir, COPILOT_HOME: home } } : null
}

// --- Per-project thresholds (.effort-guard.json, read by the hooks) ------------------

const CONFIG_FILE = '.effort-guard.json'

function readConfig(folder) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(folder, CONFIG_FILE), 'utf8').replace(/^\uFEFF/, ''))
    return c && typeof c === 'object' ? c : {}
  } catch {
    return {}
  }
}

// Returns an error message, or null when the value is valid.
function validateThreshold(value, min, max) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? null : `Enter a whole number between ${min} and ${max}.`
}

// Keeps any other key already in the file.
function writeConfig(folder, values) {
  const file = path.join(folder, CONFIG_FILE)
  const next = { ...readConfig(folder), ...values }
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
  return { file, config: next }
}

// --- Result quality (mirrors src/quality.mjs and EffortCore.kt) -----------------------

// 0..1 for one closed turn; null when there is no signal. A vote overrides the rest.
function qualityOf(entry) {
  if (!entry) return null
  if (entry.vote === 'up') return 1
  if (entry.vote === 'down') return 0
  if (!(entry.tests || entry.rework || entry.reedits)) return null
  let q = 1
  if (entry.tests === 'red') q -= 0.5
  if (entry.rework) q -= 0.4
  if (entry.reedits) q -= 0.2
  return Math.max(0, Math.round(q * 100) / 100)
}

function qualitySummary(log, n = 20) {
  const rated = (log ?? []).filter(e => qualityOf(e) !== null).slice(-n)
  const counts = { green: 0, red: 0, rework: 0, reedits: 0, up: 0, down: 0 }
  for (const e of rated) {
    if (e.tests === 'green') counts.green++
    if (e.tests === 'red') counts.red++
    if (e.rework) counts.rework++
    if (e.reedits) counts.reedits++
    if (e.vote === 'up') counts.up++
    if (e.vote === 'down') counts.down++
  }
  if (!rated.length) return { score: null, level: 'unknown', rated: 0, counts }
  const score = Math.round((rated.reduce((s, e) => s + qualityOf(e), 0) / rated.length) * 100)
  return { score, level: score >= 75 ? 'good' : score >= 50 ? 'fair' : 'poor', rated: rated.length, counts }
}

const QUALITY_HEX = { good: '#3fb950', fair: '#d29922', poor: '#f85149', unknown: '#8b949e' }

// Same lock as the hooks (a directory next to state.json), so a write from the IDE
// never interleaves with a hook's read-modify-write. Gives up after ~1.5 s.
function withStateLock(file, fn) {
  const lock = `${file}.lock`
  let held = false
  for (let i = 0; i < 75 && !held; i++) {
    try {
      fs.mkdirSync(lock)
      held = true
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 5000) {
          fs.rmdirSync(lock)
          continue
        }
      } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    return fn()
  } finally {
    if (held) {
      try {
        fs.rmdirSync(lock)
      } catch {}
    }
  }
}

function writeStateAtomic(file, state) {
  const tmp = `${file}.${process.pid}.ext.tmp`
  const json = JSON.stringify(state)
  fs.writeFileSync(tmp, json)
  try {
    fs.renameSync(tmp, file)
  } catch {
    // Windows can refuse to replace a file another process has open.
    fs.writeFileSync(file, json)
    fs.rmSync(tmp, { force: true })
  }
  stateCache.delete(file)
}

// Puts 'up' or 'down' on the last closed turn (the same vote again removes it).
function voteLast(dir, vote) {
  const file = path.join(dir, 'state.json')
  return withStateLock(file, () => {
    const state = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    const log = Array.isArray(state.log) ? [...state.log] : []
    if (!log.length) return null
    const last = { ...log[log.length - 1] }
    if (last.vote === vote) delete last.vote
    else last.vote = vote
    log[log.length - 1] = last
    writeStateAtomic(file, { ...state, log })
    return last.vote ?? null
  })
}

// --- History ------------------------------------------------------------------------

// Turns and struggling turns per day for the last `days` days (oldest first, empty days
// included). A day is the person's calendar day: `timeZone` defaults to the local one.
function dailyHistory(log, days = 14, now = Date.now(), timeZone) {
  // en-CA writes a date as yyyy-mm-dd. An unreadable time stamp makes format() throw.
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const dayKey = d => format.format(new Date(d))
  const out = []
  const index = new Map()
  // Counted back on the calendar, not in 24 h steps: a day with a clock change is 23 or 25 h.
  const today = Date.parse(`${dayKey(now)}T00:00:00Z`)
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(today - i * 86400000).toISOString().slice(0, 10)
    index.set(day, out.length)
    out.push({ day, turns: 0, struggling: 0 })
  }
  for (const e of log ?? []) {
    if (!e?.ts) continue
    let k
    try {
      k = dayKey(e.ts)
    } catch {
      continue
    }
    const i = index.get(k)
    if (i === undefined) continue
    out[i].turns++
    if (e.struggled) out[i].struggling++
  }
  return out
}

// The log split by where the turn ran, so the model for Chat and the one for the CLI
// can be chosen on their own numbers. Turns logged before 0.12.0 carry no kind.
const CHANNEL_LABEL = { agent: 'Agent', chat: 'Chat', cli: 'CLI', app: 'App', unknown: 'Before the split' }

function byChannel(log) {
  const groups = { agent: [], chat: [], cli: [], app: [], unknown: [] }
  for (const e of log ?? []) (groups[e?.kind] ?? groups.unknown).push(e)
  return Object.entries(groups).map(([kind, entries]) => {
    const struggling = entries.filter(e => e?.struggled).length
    return {
      kind,
      label: CHANNEL_LABEL[kind],
      turns: entries.length,
      struggling,
      rate: entries.length ? Math.round((struggling / entries.length) * 100) : null,
      quality: qualitySummary(entries),
      reasons: reasonCounts(entries).slice(0, 2),
      history: dailyHistory(entries),
    }
  })
}

// The log split by the agent that ran the turn (column `agent` of the CSV), so the model of
// each agent can be chosen on its own numbers. Turns without an agent are left out.
function byAgent(log) {
  const groups = new Map()
  for (const e of log ?? []) {
    if (!e?.agent) continue
    if (!groups.has(e.agent)) groups.set(e.agent, [])
    groups.get(e.agent).push(e)
  }
  return [...groups]
    .map(([agent, entries]) => {
      const struggling = entries.filter(e => e.struggled).length
      return { agent, turns: entries.length, struggling, rate: Math.round((struggling / entries.length) * 100), quality: qualitySummary(entries), reasons: reasonCounts(entries).slice(0, 2) }
    })
    .sort((a, b) => b.turns - a.turns || a.agent.localeCompare(b.agent))
}

// Queue agents run in their own worktree, with their own state: the table by agent reads
// the folder's log together with the logs of its queue worktrees.
function withQueueAgents(view, current, projects, worktrees) {
  const extra = (projects ?? []).filter(p => p.dir !== current?.dir && p.state?.cwd && (worktrees ?? []).some(wt => isInside(p.state.cwd, wt.folder)))
  if (!view || !extra.length) return view
  const log = [current, ...extra].flatMap(p => p?.state?.log ?? []).sort((a, b) => String(a?.ts ?? '').localeCompare(String(b?.ts ?? '')))
  return { ...view, agents: byAgent(log), agentsWithQueue: true }
}

function agentsHtml(agents, withQueue) {
  if (!agents?.length) return ''
  const rows = agents
    .map(a => {
      const q = a.quality.score === null ? '-' : `${a.quality.score}%`
      const why = a.reasons.map(r => `${esc(r.reason)} ${r.count}`).join(', ') || '-'
      return `<tr><th>${esc(a.agent)}</th><td>${a.turns}</td><td>${a.rate}%</td><td>${esc(q)}</td><td class="muted">${why}</td></tr>`
    })
    .join('')
  return `<h4>By agent</h4>
<table class="channels"><tr><th></th><th>turns</th><th>struggling</th><th>quality</th><th>main causes</th></tr>${rows}</table>${withQueue ? '<div class="muted">This folder and its queue worktrees.</div>' : ''}`
}

// Most frequent reasons of struggling turns, most frequent first.
function reasonCounts(log) {
  const counts = {}
  for (const e of log ?? []) if (e?.struggled) counts[e.reason ?? 'unknown'] = (counts[e.reason ?? 'unknown'] ?? 0) + 1
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count }))
}

function csvCell(v) {
  const s = String(v ?? '')
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

// One row per logged turn of every project: no commands, no tool output.
function toCsv(projects) {
  // New columns go at the end: older rows simply leave them empty.
  const rows = [['project', 'timestamp', 'struggled', 'reason', 'streak', 'tests', 'rework', 'reedits', 'vote', 'quality', 'kind', 'session', 'agent', 'episode', 'cleared', 'pause_min', 'group', 'plan', 'missing_reads', 'files', 'denied', 'gap_min']]
  for (const p of projects) {
    const group = projectGroup(p.state.cwd ?? p.dir)
    for (const e of p.state.log ?? []) {
      const q = qualityOf(e)
      rows.push([p.state.cwd ?? p.dir, e.ts ?? '', e.struggled ? 'true' : 'false', e.reason ?? '', e.streak ?? '', e.tests ?? '', e.rework ? 'true' : '', e.reedits ?? '', e.vote ?? '', q === null ? '' : q, LANE_LABEL[e.kind] ?? '', e.session ?? '', e.agent ?? '', e.episode ?? '', e.cleared === true ? 'true' : e.cleared ?? '', e.pause ?? '', group, e.plan ?? '', e.missingReads ?? '', e.files ?? '', e.denied ?? '', e.gapMin ?? ''])
    }
  }
  return rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n'
}

// 'copilot@vscode' (Copilot session of the Chat panel, agent window) -> Agent,
// 'vscode-chat' (classic local agent Chat) -> Chat, 'copilot-app' -> App,
// 'cli' / 'cli@vscode' -> CLI, 'cloud' -> Cloud.
function sessionKind(source) {
  const s = String(source ?? '')
  return s.startsWith('cli') ? 'CLI' : s === 'copilot@vscode' ? 'Agent' : s === 'vscode-chat' ? 'Chat' : s === 'copilot-app' ? 'App' : s === 'cloud' ? 'Cloud' : null
}

const LEVEL_LABEL = { idle: 'No data yet', ok: 'All good', calm: 'Very smooth', watch: 'Some struggle', warn: 'Struggling' }
// Theme colour ids (work in light and dark themes) and a hex fallback for the webview.
const LEVEL_THEME_COLOR = { ok: 'testing.iconPassed', calm: 'charts.blue', watch: 'editorWarning.foreground', warn: 'editorError.foreground' }
const LEVEL_HEX = { idle: '#8b949e', ok: '#3fb950', calm: '#58a6ff', watch: '#d29922', warn: '#f85149' }

function levelOf(state, fallbackThreshold = 3) {
  if (!state) return 'idle'
  const threshold = state.threshold || fallbackThreshold
  const streak = state.streak || 0
  const calmThreshold = state.calmThreshold || 8
  if (streak >= threshold) return 'warn'
  if (streak > 0 || state.turn?.struggled) return 'watch'
  return (state.calm || 0) >= calmThreshold ? 'calm' : 'ok'
}

// Text bar for the status bar: one segment per allowed struggling turn (max 10).
function textBar(streak, threshold) {
  const segments = Math.min(Math.max(threshold, 1), 10)
  const filled = Math.min(streak, segments)
  return '\u25B0'.repeat(filled) + '\u25B1'.repeat(segments - filled)
}

// Chat (VS Code agent) and CLI keep separate lanes in the same state file: each has
// its own open turn, streak and clean run. The main view follows the lane that needs
// attention most (then the most recent one); both are listed side by side.
const LANE_LABEL = { agent: 'Agent', chat: 'Chat', cli: 'CLI', app: 'App' }
const LANE_KEYS = ['agent', 'chat', 'cli', 'app']
const LEVEL_RANK = { warn: 3, watch: 2, calm: 1, ok: 1, idle: 0 }

function laneList(state, fallbackThreshold = 3) {
  if (!state?.lanes || typeof state.lanes !== 'object') return []
  return LANE_KEYS
    .filter(k => state.lanes[k] && typeof state.lanes[k] === 'object')
    .map(k => {
      const lane = state.lanes[k]
      const merged = { ...lane, threshold: state.threshold, calmThreshold: state.calmThreshold }
      return { kind: k, label: LANE_LABEL[k], streak: lane.streak || 0, calm: lane.calm || 0, struggling: Boolean(lane.turn?.struggled), reason: lane.turn?.reason ?? null, last: lane.last ?? null, level: levelOf(merged, fallbackThreshold), state: merged }
    })
}

function primaryLane(lanes) {
  return [...lanes].sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || String(b.last ?? '').localeCompare(String(a.last ?? '')))[0] ?? null
}

// level: idle (no data), ok, calm (long clean run: task may be easy), watch (some struggle), warn (threshold reached).
function computeView(stateIn, fallbackThreshold = 3) {
  const lanes = laneList(stateIn, fallbackThreshold)
  const primary = primaryLane(lanes)
  const state = primary ? { ...stateIn, turn: primary.state.turn, streak: primary.streak, calm: primary.calm } : stateIn
  if (!state) {
    return { level: 'idle', label: LEVEL_LABEL.idle, text: '$(pulse) effort -', tooltip: 'Effort Guard: no data for this folder yet. Use Copilot agent mode or the CLI here.', segments: fallbackThreshold, filled: 0, streak: 0, threshold: fallbackThreshold, calm: 0, calmThreshold: 8, timeline: [], hint: null }
  }
  const threshold = state.threshold || fallbackThreshold
  const streak = state.streak || 0
  const calm = state.calm || 0
  const calmThreshold = state.calmThreshold || 8
  const level = levelOf(state, fallbackThreshold)
  const log = state.log ?? []
  const struggled = log.filter(e => e.struggled).length
  const lines = [
    `Effort Guard: ${streak}/${threshold} struggling turns in a row`,
    `Turns logged: ${log.length}, struggling: ${struggled}`,
  ]
  if (state.turn?.struggled) {
    lines.push(`Current turn: struggling (${state.turn.reason})`)
  }
  const messages = adviceMessages(streak, threshold, calm)
  // action: what to do with the model settings right now.
  const action = level === 'warn' ? (streak >= threshold * 2 ? 'model-up' : 'thinking-up') : level === 'calm' ? 'down' : null
  const kind = primary ? primary.label : sessionKind(state.session?.source)
  for (const l of lanes) lines.push(`${l.label}: ${l.streak}/${threshold} in a row${l.struggling ? ', current turn struggling' : ''}`)
  const tag = kind ? ` (${kind} session)` : ''
  const base = action === 'model-up' ? messages.escalate : action === 'thinking-up' ? messages.warn : action === 'down' ? messages.calm : null
  const hint = base ? base + tag : null
  if (hint) lines.push(hint)
  const q = qualitySummary(log)
  if (q.score !== null) lines.push(`Result quality: ${q.score}% (${q.level}) over ${q.rated} turns`)
  const icon = level === 'warn' ? 'warning' : level === 'calm' ? 'check' : 'pulse'
  return {
    level,
    label: LEVEL_LABEL[level],
    text: `$(${icon}) ${textBar(streak, threshold)} ${streak}/${threshold}`,
    tooltip: lines.join('\n'),
    message: hint ? `Effort Guard: ${hint}` : null,
    messages,
    action,
    segments: Math.min(Math.max(threshold, 1), 10),
    filled: Math.min(streak, Math.min(Math.max(threshold, 1), 10)),
    streak,
    threshold,
    calm,
    calmThreshold,
    timeline: log.slice(-24).map(e => Boolean(e.struggled)),
    // Minutes of the longest pause inside each of those turns (0: none).
    pauses: log.slice(-24).map(e => (Number.isFinite(e.pause) && e.pause > 0 ? e.pause : 0)),
    // The same turns, named: which lane, session and agent stood still and for how long,
    // so a long turn is not read as the agent's work (newest first).
    pausedTurns: log.slice(-24).filter(e => Number.isFinite(e.pause) && e.pause > 0).reverse().map(e => ({ ts: e.ts ?? null, kind: LANE_LABEL[e.kind] ?? null, session: e.session ?? null, agent: e.agent ?? null, pause: e.pause })),
    hint,
    session: state.session ?? null,
    kind,
    sessions: (state.sessions ?? []).map(x => ({ kind: sessionKind(x.source), source: x.source, id: x.id, last: x.last })),
    lanes: lanes.map(({ state: _s, ...l }) => l),
    resetAt: state.resetAt ?? null,
    cwd: state.cwd ?? null,
    updated: state.updated ?? null,
    history: dailyHistory(log),
    reasons: reasonCounts(log),
    channels: byChannel(log),
    agents: byAgent(log),
    quality: qualitySummary(log),
    lastVote: log.length ? log[log.length - 1].vote ?? null : null,
  }
}

const ACTION_BADGE = { 'thinking-up': '\u2191 Raise thinking', 'model-up': '\u2191\u2191 Upgrade model', down: '\u2193 Downgrade' }

// The advice for each situation, in the order the user should try it.
function adviceMessages(streak, threshold, calm) {
  return {
    warn: `${Math.max(streak, threshold)} struggling turns in a row: raise the thinking / reasoning effort, the task may need more deliberation.`,
    escalate: `${Math.max(streak, threshold * 2)} struggling turns in a row, more thinking did not help: switch to a more powerful model.`,
    calm: `${calm} turns with code changes and green tests, none struggling: the task looks easy, downgrade to a lighter model or lower the thinking effort to save tokens.`,
  }
}

// Fixed per process: a new nonce on every render would reload the panel each time.
const NONCE = crypto.randomBytes(16).toString('base64')

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function ageText(iso, now = Date.now()) {
  if (!iso) return '-'
  const s = Math.max(0, Math.round((now - new Date(iso)) / 1000))
  if (Number.isNaN(s)) return '-'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

// 149 -> '2h29m', 45 -> '45 min'.
function minutesText(min) {
  const m = Math.round(Number(min) || 0)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

// '2026-12-09T14:30:04Z' -> '09/12 15:30' in the local time zone ('' when unreadable).
function whenText(iso) {
  const d = new Date(iso ?? '')
  if (Number.isNaN(d.getTime())) return ''
  const two = n => String(n).padStart(2, '0')
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`
}

// One line per turn with a pause: "pause 2h08m · CLI · cli-context-updater · d6da09e9".
function pausedTurnsHtml(turns) {
  if (!turns?.length) return ''
  const items = turns
    .map(t => {
      const who = [t.kind, t.agent, t.session].filter(Boolean).map(esc).join(' \u00b7 ')
      const when = whenText(t.ts)
      return `<li><b>pause ${esc(minutesText(t.pause))}</b>${who ? ` \u00b7 ${who}` : ''}${when ? ` <span class="muted">turn ended ${esc(when)}</span>` : ''}</li>`
    })
    .join('')
  return `<h4>Pauses inside turns</h4><ul class="pauses">${items}</ul><div class="muted">The duration of these turns includes the pause: it is not the agent's work.</div>`
}

// --- Queue worktrees -------------------------------------------------------------------

// A queue of agents works in its own git worktree, next to the project: a folder named
// `<project>-agent` or a worktree on an `agent/queue-*` branch. Its hooks write their own
// state (one per folder), so its sessions would never show in the project's panel.
const QUEUE_BRANCH = /^agent\/queue/
const QUEUE_SUFFIX = '-agent'

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
}

// Queue worktrees of one workspace folder: the linked worktrees listed in its
// .git/worktrees that look like a queue, plus a sibling `<folder>-agent` folder.
function queueWorktrees(folder) {
  const out = new Map()
  const add = (dir, branch) => {
    const key = norm(dir)
    if (key && key !== norm(folder) && !out.has(key)) out.set(key, { folder: dir, name: path.basename(dir), branch: branch ?? null })
  }
  const gitDir = path.join(folder, '.git')
  let entries = []
  try {
    if (fs.statSync(gitDir).isDirectory()) entries = fs.readdirSync(path.join(gitDir, 'worktrees'))
  } catch {}
  for (const name of entries) {
    const meta = path.join(gitDir, 'worktrees', name)
    const pointer = readText(path.join(meta, 'gitdir')) // <worktree>/.git
    if (!pointer) continue
    const dir = path.dirname(path.resolve(meta, pointer))
    const head = readText(path.join(meta, 'HEAD')) ?? ''
    const branch = head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null
    if ((branch && QUEUE_BRANCH.test(branch)) || path.basename(dir).endsWith(QUEUE_SUFFIX)) add(dir, branch)
  }
  const sibling = String(folder).replace(/[\\/]+$/, '') + QUEUE_SUFFIX
  try {
    if (fs.statSync(sibling).isDirectory()) add(sibling, null)
  } catch {}
  return [...out.values()]
}

// The project a folder belongs to: the main checkout for a linked git worktree (its
// .git file points into <main>/.git/worktrees/<name>) or for a `<project>-agent`
// sibling, else the folder itself. Groups a queue with its project in the CSV.
function projectGroup(cwd) {
  const dir = String(cwd ?? '')
  if (!dir) return ''
  const pointer = readText(path.join(dir, '.git'))
  const m = pointer && /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(pointer)
  if (m) return path.resolve(dir, m[1])
  const trimmed = dir.replace(/[\\/]+$/, '')
  if (trimmed.endsWith(QUEUE_SUFFIX)) {
    const main = trimmed.slice(0, -QUEUE_SUFFIX.length)
    try {
      if (fs.statSync(main).isDirectory()) return main
    } catch {}
  }
  return dir
}

// Sessions of the queue worktrees, most recent first, each with the worktree it ran in.
function queueSessions(projects, worktrees, limit = 5) {
  const out = []
  for (const wt of worktrees ?? []) {
    for (const p of projects ?? []) {
      if (!p.state?.cwd || !isInside(p.state.cwd, wt.folder)) continue
      for (const x of p.state.sessions ?? []) {
        if (x && x.id) out.push({ kind: sessionKind(x.source), source: x.source, id: x.id, last: x.last ?? null, name: wt.name, folder: wt.folder, branch: wt.branch })
      }
    }
  }
  out.sort((a, b) => String(b.last ?? '').localeCompare(String(a.last ?? '')))
  return out.slice(0, limit)
}

// "last hook" of each lane counts the queue worktrees too: the queue runs in its own
// folder (its own state), so the main folder's lane can look 50 minutes idle while the
// queue's agent worked 14 minutes ago. Only the time changes (`viaQueue` says so); the
// streak and the turn of the lane stay those of the main folder.
function withQueueActivity(view, projects, worktrees) {
  if (!view || !Array.isArray(view.lanes) || !view.lanes.length) return view
  const newest = {}
  for (const wt of worktrees ?? []) {
    for (const p of projects ?? []) {
      if (!p.state?.cwd || !isInside(p.state.cwd, wt.folder)) continue
      for (const k of LANE_KEYS) {
        const t = p.state.lanes?.[k]?.last
        if (t && (!newest[k] || String(t) > newest[k])) newest[k] = t
      }
    }
  }
  const lanes = view.lanes.map(l => (newest[l.kind] && String(newest[l.kind]) > String(l.last ?? '') ? { ...l, last: newest[l.kind], viaQueue: true } : l))
  return { ...view, lanes }
}

// Bar chart (inline SVG) of the turns per day: struggling turns in red on top of the clean ones.
function historySvg(history) {
  const max = Math.max(1, ...history.map(h => h.turns))
  const w = 12
  const gap = 4
  const h = 48
  const bars = history
    .map((d, i) => {
      const x = i * (w + gap)
      const total = Math.round((d.turns / max) * h)
      const bad = Math.round((d.struggling / max) * h)
      const label = `${d.day}: ${d.turns} turns, ${d.struggling} struggling`
      return `<g><title>${esc(label)}</title><rect x="${x}" y="${h - total}" width="${w}" height="${Math.max(total - bad, 0)}" fill="${LEVEL_HEX.ok}" rx="2"/><rect x="${x}" y="${h - bad}" width="${w}" height="${bad}" fill="${LEVEL_HEX.warn}" rx="2"/>${d.turns === 0 ? `<rect x="${x}" y="${h - 1}" width="${w}" height="1" fill="#8884"/>` : ''}</g>`
    })
    .join('')
  const width = history.length * (w + gap) - gap
  return `<svg class="chart" viewBox="0 0 ${width} ${h}" width="100%" height="${h}" preserveAspectRatio="none" role="img" aria-label="Turns per day, last ${history.length} days">${bars}</svg>`
}

const QUALITY_LABEL = { good: 'Good', fair: 'Mixed', poor: 'Poor', unknown: 'No signal yet' }

// Result quality: score of the last rated turns, what it is made of, and the vote buttons.
function qualityHtml(view) {
  const q = view.quality
  if (!q) return ''
  const c = q.counts
  const parts = [
    c.green && `${c.green} green tests`,
    c.red && `${c.red} red tests`,
    c.rework && `${c.rework} asked to redo`,
    c.reedits && `${c.reedits} re-edited files`,
    c.up && `${c.up} \u{1F44D}`,
    c.down && `${c.down} \u{1F44E}`,
  ].filter(Boolean)
  const score = q.score === null ? '-' : `${q.score}%`
  const canVote = (view.timeline ?? []).length > 0
  return `<h4>Result quality</h4>
<div class="quality"><b style="color:${QUALITY_HEX[q.level]}">${esc(QUALITY_LABEL[q.level])} ${esc(score)}</b> <span class="muted">${q.rated ? `last ${q.rated} rated turns` : 'tests, follow-up prompts, re-edits and votes'}</span></div>
${parts.length ? `<div class="muted">${esc(parts.join(' \u00b7 '))}</div>` : ''}
${canVote ? `<div class="row vote"><button data-msg="vote-up" class="secondary${view.lastVote === 'up' ? ' on' : ''}" title="The last turn gave a good result">\u{1F44D} Good result</button><button data-msg="vote-down" class="secondary${view.lastVote === 'down' ? ' on' : ''}" title="The last turn gave a bad result">\u{1F44E} Bad result</button></div>` : ''}`
}

// Chat and CLI side by side: turns, how often they struggled, result quality, main causes
// and a small history each. A Chat row with no turns while the CLI has some is said out
// loud: the usual cause is that the Chat hooks are not running (or are seen as CLI).
function channelsHtml(channels) {
  const list = (channels ?? []).filter(c => c.turns > 0)
  if (!list.some(c => c.turns > 0)) return ''
  const cli = list.find(c => c.kind === 'cli')
  const rows = list
    .map(c => {
      const q = c.quality.score === null ? '-' : `${c.quality.score}%`
      const why = c.reasons.map(r => `${esc(r.reason)} ${r.count}`).join(', ') || '-'
      return `<tr><th>${esc(c.label)}</th><td>${c.turns}</td><td>${c.rate === null ? '-' : `${c.rate}%`}</td><td>${esc(q)}</td><td class="muted">${why}</td></tr>`
    })
    .join('')
  const charts = list
    .filter(c => c.turns > 0 && c.kind !== 'unknown' && c.history.some(d => d.turns))
    .map(c => `<div class="muted">${esc(c.label)}</div>${historySvg(c.history)}`)
    .join('')
  const chat = list.find(c => c.kind === 'chat')
  // Every hook call so far comes from the Copilot CLI: the terminal and also the CLI
  // sessions opened in the VS Code Chat panel (they run the same CLI, hooks included).
  // So an empty Chat lane is not an error: it is said calmly, and only the local agent
  // Chat (which loads hooks from chat.hookFilesLocations) would fill it.
  const warn = !chat && cli && !list.some(c => c.kind === 'app' || c.kind === 'agent') ? `<div class="muted">No Agent or Chat turn in this folder yet: all turns came from the Copilot CLI. Copilot sessions of the VS Code Chat panel (agent window) count as Agent once the hooks are updated.<button data-msg="install">Update hooks</button></div>` : ''
  return `<h4>By channel</h4>
<table class="channels"><tr><th></th><th>turns</th><th>struggling</th><th>quality</th><th>main causes</th></tr>${rows}</table>
${charts}${warn}`
}

// HTML of the side panel: a segmented bar that changes colour with the model's effort level.
function renderHtml(view, now = Date.now()) {
  const color = LEVEL_HEX[view.level]
  const segs = Array.from({ length: view.segments }, (_, i) => `<span class="seg${i < view.filled ? ' on' : ''}"></span>`).join('')
  const pauses = view.pauses ?? []
  const dots = view.timeline.length
    ? view.timeline.map((st, i) => (pauses[i] ? `<span class="dot ${st ? 'bad' : 'good'} pause" title="Pause or PC asleep: ${esc(minutesText(pauses[i]))} without activity inside this turn"></span>` : `<span class="dot ${st ? 'bad' : 'good'}"></span>`)).join('')
    : '<span class="muted">no turns yet</span>'
  const paused = pauses.filter(Boolean)
  const pauseNote = paused.length ? `<div class="muted">Dashed outline: pause or PC asleep inside the turn (${paused.length === 1 ? esc(minutesText(paused[0])) : `${paused.length} turns, longest ${esc(minutesText(Math.max(...paused)))}`}). Not counted as work.</div>` : ''
  const session = view.session ? `${esc(view.session.source)} / ${esc(view.session.id)}` : '-'
  const badge = view.action ? `<span class="badge">${esc(ACTION_BADGE[view.action] + (view.kind ? ' \u00b7 ' + view.kind : ''))}</span>` : ''
  const sessions = (view.sessions ?? [])
    .map((x, i) => `<li>${i === 0 ? '<b>' : ''}${esc(x.kind ?? x.source)} / ${esc(x.id)}${i === 0 ? '</b> (latest)' : ''} <span class="muted">${esc(ageText(x.last, now))}</span></li>`)
    .concat((view.queue ?? []).map(x => `<li>${esc(x.kind ?? x.source)} / ${esc(x.id)} <span class="tag" title="${esc(x.folder)}">queue \u00b7 ${esc(x.name)}</span> <span class="muted">${esc(ageText(x.last, now))}</span></li>`))
    .join('')
  const kinds = [...new Set([...(view.sessions ?? []), ...(view.queue ?? [])].map(x => x.kind).filter(Boolean))]
  const sessionsNote = `${kinds.length > 1 ? `${kinds.join(', ').replace(/, ([^,]*)$/, ' and $1')} have separate streaks in each folder; sessions of the same kind share theirs.` : 'Sessions of the same kind share one streak in each folder.'}${view.queue?.length ? ' Queue sessions run in their own worktree and keep their own streaks.' : ''}`
  const lanes = (view.lanes ?? []).length
    ? `<h4>${view.lanes.length > 1 ? view.lanes.map(l => l.label).join(', ').replace(/, ([^,]*)$/, ' and $1') : 'Lanes'}</h4><div class="lanes">${view.lanes
        .map(l => `<div class="lane" style="--l:${LEVEL_HEX[l.level]}"><b>${esc(l.label)}</b> <span class="muted">${esc(LEVEL_LABEL[l.level])}</span><div class="mini">${Array.from({ length: view.segments }, (_, i) => `<span class="${i < Math.min(l.streak, view.segments) ? 'on' : ''}"></span>`).join('')}</div><span class="muted">${l.streak}/${view.threshold} in a row${l.struggling ? ' \u00b7 turn struggling' : ''}<br>last hook ${esc(ageText(l.last, now))}${l.viaQueue ? ' (queue)' : ''}</span></div>`)
        .join('')}</div>`
    : ''
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${NONCE}';">
<style>
  :root { --c: ${color}; }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 10px 12px; }
  .level { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
  .level b { font-size: 1.25em; color: var(--c); }
  .count { opacity: .75; }
  .badge { background: var(--c); color: #0d1117; border-radius: 10px; padding: 1px 8px; font-size: .8em; font-weight: 600; }
  .bar { display: flex; gap: 4px; margin: 6px 0 12px; }
  .seg { flex: 1; height: 14px; border-radius: 3px; background: var(--vscode-input-background, #3338); border: 1px solid var(--vscode-widget-border, #8884); }
  .seg.on { background: var(--c); border-color: var(--c); }
  .calm { height: 6px; border-radius: 3px; background: var(--vscode-input-background, #3338); margin: 2px 0 12px; overflow: hidden; }
  .calm i { display: block; height: 100%; width: ${Math.min(100, Math.round((view.calm / Math.max(view.calmThreshold, 1)) * 100))}%; background: ${LEVEL_HEX.calm}; }
  h4 { margin: 12px 0 4px; font-weight: 600; opacity: .8; text-transform: uppercase; font-size: .75em; letter-spacing: .04em; }
  .timeline { display: flex; flex-wrap: wrap; gap: 3px; }
  .dot { width: 10px; height: 10px; border-radius: 2px; }
  .dot.good { background: ${LEVEL_HEX.ok}; }
  .dot.bad { background: ${LEVEL_HEX.warn}; }
  .dot.pause { outline: 1px dashed var(--vscode-foreground); outline-offset: 1px; opacity: .55; }
  .tag { font-size: .8em; padding: 0 5px; border-radius: 8px; border: 1px solid var(--vscode-widget-border, #8886); }
  .hint { margin-top: 12px; padding: 8px; border-left: 3px solid var(--c); background: var(--vscode-textBlockQuote-background, #8881); }
  .muted { opacity: .65; font-size: .9em; }
  button { margin-top: 12px; width: 100%; padding: 6px; border: 0; border-radius: 3px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  ul { margin: 4px 0; padding-left: 18px; line-height: 1.5; }
  .meta { margin-top: 12px; line-height: 1.5; }
  .chart { display: block; margin: 4px 0 2px; }
  .quality b { font-size: 1.1em; }
  .vote button.on { outline: 2px solid var(--c); }
  .row { display: flex; gap: 6px; }
  .row button { margin-top: 6px; }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .lanes { display: flex; gap: 6px; }
  .lane { flex: 1; padding: 6px; border-radius: 4px; border: 1px solid var(--vscode-widget-border, #8884); border-top: 3px solid var(--l); line-height: 1.4; }
  .lane b { color: var(--l); }
  .mini { display: flex; gap: 2px; margin: 4px 0; }
  .mini span { flex: 1; height: 6px; border-radius: 2px; background: var(--vscode-input-background, #3338); }
  .mini span.on { background: var(--l); }
  .channels { width: 100%; border-collapse: collapse; font-size: .9em; }
  .channels th, .channels td { text-align: left; padding: 2px 6px 2px 0; }
  .channels tr:first-child th { opacity: .65; font-weight: 400; }
</style></head><body>
<div class="level"><b>${esc(view.label)}</b>${badge}<span class="count">${view.streak}/${view.threshold} struggling turns in a row</span></div>
<div class="bar">${segs}</div>
<h4 title="Turns with code changes and green tests since the last struggling one">Green code turns (${view.calm}/${view.calmThreshold})</h4>
<div class="calm"><i></i></div>
${lanes}
${qualityHtml(view)}
<h4>Last turns</h4>
<div class="timeline">${dots}</div>
${pauseNote}
${pausedTurnsHtml(view.pausedTurns)}
${view.hint ? `<div class="hint">${esc(view.hint)}</div>` : ''}
${channelsHtml(view.channels)}
${agentsHtml(view.agents, view.agentsWithQueue)}
${sessions ? `<h4>Sessions in this folder${view.queue?.length ? ' and its queue' : ''}</h4><ul>${sessions}</ul><div class="muted">${esc(sessionsNote)}</div>` : ''}
${view.history?.some(d => d.turns) ? `<h4>Last ${view.history.length} days</h4>${historySvg(view.history)}<div class="muted">${esc(view.history[0].day)} \u2192 ${esc(view.history.at(-1).day)} \u00b7 red: struggling turns</div>` : ''}
${view.reasons?.length ? `<h4>Why it struggled</h4><ul>${view.reasons.map(r => `<li>${esc(r.reason)}: ${r.count}</li>`).join('')}</ul>` : ''}
${view.hooks && !view.hooks.installed ? `<div class="hint">The Copilot hooks are not installed, so there is nothing to show yet.<button data-msg="install">Install hooks</button></div>` : ''}
${view.capture ? `<div class="hint">Payload capture is <b>on</b>${view.captureUntil ? ` until ${esc(whenText(new Date(view.captureUntil).toISOString()))}, then it switches itself off` : ''}: the hooks save every event (secrets masked) so the real field names can be checked.</div>` : ''}
${view.hooks?.outdated ? `<div class="hint">The installed hooks are older than this extension.<button data-msg="install">Update hooks</button></div>` : ''}
<button id="reset" data-msg="reset" title="Use it after changing model or thinking effort">Reset after changing model / thinking</button>
<div class="row"><button data-msg="capture" class="secondary" title="Saves the raw hook payloads (secrets masked) so the field names Copilot really sends can be checked">${view.capture ? 'Stop capturing payloads' : 'Capture payloads'}</button><button data-msg="payloads" class="secondary" title="Copies the shape of the captured payloads (field names and types, no values) to the clipboard">Copy payload summary</button></div>
<div class="row"><button data-msg="thresholds" class="secondary">Thresholds (${view.threshold} / ${view.calmThreshold})\u2026</button><button data-msg="csv" class="secondary">Export CSV</button></div>
<div class="meta muted">Session: ${session}<br>Folder: ${esc(view.cwd ?? '-')}<br>Last activity: ${esc(ageText(view.updated, now))}</div>
<script nonce="${NONCE}">const vs = acquireVsCodeApi(); document.querySelectorAll('button[data-msg]').forEach(b => b.addEventListener('click', () => vs.postMessage({ type: b.dataset.msg })))</script>
</body></html>`
}

// Which notification to show, if any: 'warn' when the streak has just reached the
// threshold, 'escalate' at twice the threshold, 'calm' at the calm threshold.
// With Chat and CLI lanes each lane is compared with its own previous value: the
// top-level streak mirrors whichever lane acted last, so it jumps between the two and
// would raise the same notification again at every switch.
function shouldNotify(prev, cur, fallbackThreshold = 3) {
  if (!cur) return null
  const threshold = cur.threshold || fallbackThreshold
  const calmThreshold = cur.calmThreshold || 8
  const lanes = cur.lanes && typeof cur.lanes === 'object' ? LANE_KEYS.filter(k => cur.lanes[k] && typeof cur.lanes[k] === 'object') : []
  // A lane seen for the first time is compared with the state before lanes existed.
  const pairs = lanes.length ? lanes.map(k => [prev?.lanes?.[k] ?? (prev?.lanes ? null : prev), cur.lanes[k]]) : [[prev, cur]]
  const crossed = (key, limit) => pairs.some(([p, c]) => (c[key] || 0) >= limit && (p?.[key] || 0) < limit)
  if (crossed('streak', threshold * 2)) return 'escalate'
  if (crossed('streak', threshold)) return 'warn'
  if (crossed('calm', calmThreshold)) return 'calm'
  return null
}

function formatReport(projects, now = Date.now()) {
  if (!projects.length) return 'No state recorded yet. Run Copilot with the hooks installed.'
  const sorted = [...projects].sort((a, b) => String(b.state.updated ?? '').localeCompare(String(a.state.updated ?? '')))
  return sorted
    .map(p => {
      const s = p.state
      const log = s.log ?? []
      const age = s.updated ? `${Math.round((now - new Date(s.updated)) / 60000)} min ago` : '-'
      return `${s.cwd ?? p.dir}\n  turns ${log.length}, struggling ${log.filter(e => e.struggled).length}, streak ${s.streak ?? 0}/${s.threshold ?? 3}, last activity ${age}`
    })
    .join('\n\n')
}

// chat.hookFilesLocations maps a folder to on/off: adds the hooks folder, keeps the others.
function withHookLocation(current, dir) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
  const norm = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const key = Object.keys(base).find(k => norm(k) === norm(dir))
  return { ...base, [key ?? dir]: true }
}

module.exports = { projectGroup, minutesText, whenText, pausedTurnsHtml, queueWorktrees, queueSessions, withQueueActivity, withHookLocation, captureFlag, captureOn, setCapture, payloadSummaryCommand, qualityOf, qualitySummary, voteLast, byAgent, withQueueAgents, captureExpiry, QUALITY_HEX, hooksStatus, readConfig, writeConfig, validateThreshold, dailyHistory, reasonCounts, toCsv, historySvg, CONFIG_FILE, readState, resetProject, sessionKind, copilotHome, readProjects, findState, computeView, byChannel, levelOf, textBar, renderHtml, shouldNotify, formatReport, isInside, LEVEL_THEME_COLOR, LEVEL_HEX }
