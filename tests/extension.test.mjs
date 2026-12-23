import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lib = createRequire(import.meta.url)('../vscode-extension/lib.js')

test('computeView: idle, ok, watch and warn levels', () => {
  assert.equal(lib.computeView(null).level, 'idle')
  assert.equal(lib.computeView({ streak: 0, turn: {}, log: [] }).level, 'ok')
  assert.equal(lib.computeView({ streak: 1, threshold: 3, turn: {}, log: [] }).text, '$(pulse) \u25B0\u25B1\u25B1 1/3')
  const warn = lib.computeView({ streak: 3, threshold: 3, turn: {}, log: [] })
  assert.equal(warn.level, 'warn')
  assert.match(warn.tooltip, /raise the thinking/)
  assert.equal(warn.action, 'thinking-up')
  const esc = lib.computeView({ streak: 6, threshold: 3, turn: {}, log: [] })
  assert.equal(esc.action, 'model-up')
  assert.match(esc.message, /more powerful model/)
  assert.match(lib.renderHtml(esc), /Upgrade model/)
  assert.equal(lib.computeView({ streak: 0, turn: { struggled: true, reason: 'tool_error' }, log: [] }).level, 'watch')
})

test('shouldNotify fires only when the streak crosses the threshold', () => {
  assert.equal(lib.shouldNotify({ streak: 2 }, { streak: 3, threshold: 3 }), 'warn')
  assert.equal(lib.shouldNotify({ streak: 3 }, { streak: 4, threshold: 3 }), null)
  assert.equal(lib.shouldNotify(null, { streak: 1, threshold: 3 }), null)
  assert.equal(lib.shouldNotify({ streak: 2 }, null), null)
  assert.equal(lib.shouldNotify({ calm: 7 }, { streak: 0, calm: 8, calmThreshold: 8 }), 'calm')
  assert.equal(lib.shouldNotify({ calm: 8 }, { streak: 0, calm: 9, calmThreshold: 8 }), null)
})

test('findState matches the workspace folder or a subfolder, case-insensitively on Windows paths, newest first', () => {
  const projects = [
    { dir: 'a', state: { cwd: 'C:\\Users\\x\\proj\\sub', updated: '2026-11-02T10:00:00Z', streak: 1 } },
    { dir: 'b', state: { cwd: 'C:\\Users\\x\\proj', updated: '2026-11-02T12:00:00Z', streak: 2 } },
    { dir: 'c', state: { cwd: 'C:\\Users\\x\\other', updated: '2026-11-02T13:00:00Z', streak: 0 } },
  ]
  assert.equal(lib.findState(projects, ['c:\\users\\x\\PROJ']).dir, 'b')
  assert.equal(lib.findState(projects, ['C:\\Users\\x\\nothing']), null)
  assert.equal(lib.isInside('/a/bc', '/a/b'), false)
})

test('readProjects loads state.json files written by the hooks', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-ext-'))
  mkdirSync(join(home, 'effort-guard', 'state', 'abc'), { recursive: true })
  writeFileSync(join(home, 'effort-guard', 'state', 'abc', 'state.json'), JSON.stringify({ cwd: '/w', streak: 2, log: [] }))
  const projects = lib.readProjects(home)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].state.streak, 2)
  assert.deepEqual(lib.readProjects(join(home, 'missing')), [])
  assert.match(lib.formatReport(projects), /\/w\n  turns 0/)
})

test('computeView suggests a lighter model after a long clean run, a stronger one when struggling', () => {
  const calm = lib.computeView({ streak: 0, calm: 8, calmThreshold: 8, turn: {}, log: [] })
  assert.equal(calm.level, 'calm')
  assert.match(calm.message, /downgrade to a lighter model/)
  assert.equal(calm.action, 'down')
  assert.equal(lib.computeView({ streak: 0, calm: 3, calmThreshold: 8, turn: {}, log: [] }).level, 'ok')
  const warn = lib.computeView({ streak: 3, threshold: 3, calm: 0, turn: {}, log: [] })
  assert.match(warn.message, /raise the thinking/)
})

test('side panel html: segments follow the streak, colour follows the level, text is escaped', () => {
  const view = lib.computeView({ streak: 2, threshold: 3, turn: {}, log: [{ struggled: false }, { struggled: true }], session: { source: 'cli', id: '<x>' }, cwd: '/w', updated: new Date().toISOString() })
  const html = lib.renderHtml(view)
  assert.equal((html.match(/class="seg on"/g) ?? []).length, 2)
  assert.equal((html.match(/class="seg"/g) ?? []).length, 1)
  assert.match(html, /--c: #d29922/)
  assert.match(html, /class="dot good"/)
  assert.match(html, /class="dot bad"/)
  assert.match(html, /cli \/ &lt;x&gt;/)
  assert.match(lib.renderHtml(lib.computeView({ streak: 3, threshold: 3, turn: {}, log: [] })), /--c: #f85149/)
  assert.match(lib.renderHtml(lib.computeView(null)), /No data yet/)
})

test('shouldNotify escalates at twice the threshold', () => {
  assert.equal(lib.shouldNotify({ streak: 5 }, { streak: 6, threshold: 3 }), 'escalate')
  assert.equal(lib.shouldNotify({ streak: 6 }, { streak: 7, threshold: 3 }), null)
})

test('advice is labelled with the session kind and the panel lists the sessions and a reset button', () => {
  const state = { streak: 0, calm: 8, calmThreshold: 8, turn: {}, log: [], session: { source: 'cli@vscode', id: 'abc' }, sessions: [{ source: 'cli@vscode', id: 'abc', last: '2026-11-03T10:00:00Z' }, { source: 'vscode-chat', id: 'def', last: '2026-11-03T09:00:00Z' }] }
  const view = lib.computeView(state)
  assert.equal(view.kind, 'CLI')
  assert.match(view.hint, /downgrade.*\(CLI session\)/)
  const html = lib.renderHtml(view)
  assert.match(html, /Downgrade \u00b7 CLI/)
  assert.match(html, /Chat \/ def/)
  assert.match(html, /id="reset"/)
  assert.equal(lib.renderHtml(view), html, 'html must be stable between renders')
})

test('resetProject clears streaks and keeps the history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-reset-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ streak: 4, calm: 0, log: [{ struggled: true }], turn: { struggled: true, reason: 'x' }, cwd: '/p' }))
  const next = lib.resetProject(dir)
  assert.equal(next.streak, 0)
  assert.equal(next.turn.struggled, false)
  assert.equal(next.log.length, 1)
  assert.equal(next.cwd, '/p')
  // G: the open turn keeps its session (the row it becomes names it) and is marked ended.
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ log: [], turn: { struggled: true, session: 's1', agent: 'planner' }, lanes: { agent: { turn: { session: 'a1' } } } }))
  const kept = lib.resetProject(dir)
  assert.deepEqual([kept.turn.session, kept.turn.agent, kept.turn.struggled, kept.turn.ended], ['s1', 'planner', false, true])
  assert.equal(kept.lanes.agent.turn.session, 'a1')
})

import { readFileSync, statSync, utimesSync, readdirSync } from 'node:fs'

const shared = JSON.parse(readFileSync(new URL('./fixtures/shared/views.json', import.meta.url), 'utf8'))

test('shared fixtures: same level, action, bar and advice as the IntelliJ plugin', () => {
  for (const c of shared.views) {
    const v = lib.computeView(c.state)
    assert.equal(v.level, c.level, c.name)
    assert.equal(v.action ?? null, c.action, c.name)
    assert.equal(v.hint ?? null, c.hint, c.name)
    if (c.bar) assert.equal(lib.textBar(v.streak, v.threshold), c.bar, c.name)
  }
  for (const n of shared.notify) {
    assert.equal(lib.shouldNotify(n.prev, n.cur), n.notice, JSON.stringify(n))
  }
})

test('readProjects also reads the per-repo state of the workspace folders', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-home-'))
  const repo = mkdtempSync(join(tmpdir(), 'eg-repo-'))
  mkdirSync(join(repo, '.effort-guard'))
  writeFileSync(join(repo, '.effort-guard', 'state.json'), JSON.stringify({ streak: 1, log: [] }))
  const projects = lib.readProjects(home, [repo])
  assert.equal(projects.length, 1)
  assert.equal(projects[0].state.cwd, repo) // no cwd recorded: the repo folder is used
  assert.equal(lib.findState(projects, [repo]).state.streak, 1)
})

test('readState reuses the parsed file until it changes and keeps the last good copy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-cache-'))
  const file = join(dir, 'state.json')
  const cache = new Map()
  writeFileSync(file, JSON.stringify({ streak: 1 }))
  const first = lib.readState(file, cache)
  assert.equal(lib.readState(file, cache), first, 'unchanged file: same object, not parsed again')
  writeFileSync(file, '{"streak": 2')
  const later = new Date(Date.now() + 5000)
  utimesSync(file, later, later)
  assert.equal(lib.readState(file, cache).streak, 1, 'half-written file: last good copy')
  writeFileSync(file, JSON.stringify({ streak: 3 }))
  utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000))
  assert.equal(lib.readState(file, cache).streak, 3)
})

test('resetProject writes atomically (no temporary file left)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-reset2-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ streak: 4, log: [], turn: {} }))
  lib.resetProject(dir)
  assert.deepEqual(readdirSync(dir), ['state.json'])
})

test('shared fixtures: daily history and reasons match the IntelliJ plugin', () => {
  for (const h of shared.history) {
    // The fixtures are written in UTC days, whatever the machine's time zone.
    assert.deepEqual(lib.dailyHistory(h.log, h.days, Date.parse(h.now), 'UTC'), h.expected)
    assert.deepEqual(lib.reasonCounts(h.log).map(r => [r.reason, r.count]), h.reasons)
  }
})

test('history chart and buttons are in the panel', () => {
  const now = new Date().toISOString()
  const view = lib.computeView({ streak: 0, threshold: 4, calmThreshold: 9, turn: {}, log: [{ ts: now, struggled: true, reason: 'tool_error' }, { ts: now, struggled: false }] })
  assert.equal(view.history.length, 14)
  assert.equal(view.history.at(-1).turns, 2)
  const html = lib.renderHtml(view)
  assert.match(html, /<svg class="chart"/)
  assert.match(html, /tool_error: 1/)
  assert.match(html, /data-msg="thresholds" class="secondary">Thresholds \(4 \/ 9\)/)
  assert.match(html, /data-msg="csv"/)
  assert.doesNotMatch(html, /Install hooks/)
  assert.match(lib.renderHtml({ ...view, hooks: { installed: false } }), /data-msg="install">Install hooks/)
  assert.match(lib.renderHtml({ ...view, hooks: { installed: true, outdated: true } }), /Update hooks/)
})

test('thresholds file: validated, merged with other keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-cfg-'))
  writeFileSync(join(dir, '.effort-guard.json'), JSON.stringify({ note: 'team' }))
  lib.writeConfig(dir, { threshold: 4, calmThreshold: 10 })
  assert.deepEqual(lib.readConfig(dir), { note: 'team', threshold: 4, calmThreshold: 10 })
  assert.equal(lib.validateThreshold('4', 1, 100), null)
  assert.notEqual(lib.validateThreshold('0', 1, 100), null)
  assert.notEqual(lib.validateThreshold('2.5', 1, 100), null)
})

test('CSV export: one row per turn, quoted when needed, no commands', () => {
  const csv = lib.toCsv([{ dir: 'd', state: { cwd: 'C:\\a,b', log: [{ ts: 't1', struggled: true, reason: 'tool_error', streak: 1 }] } }])
  assert.equal(csv, 'project,timestamp,struggled,reason,streak,tests,rework,reedits,vote,quality,kind,session,agent,episode,cleared,pause_min,group,plan,missing_reads,files,denied,gap_min\n"C:\\a,b",t1,true,tool_error,1,,,,,,,,,,,,"C:\\a,b",,,,,\n')
  const tagged = lib.toCsv([{ dir: 'd', state: { log: [{ ts: 't2', struggled: false, reason: null, streak: 0, tests: 'green', kind: 'cli', session: 'ab12', agent: 'reviewer', episode: 'gap', cleared: 'tool_error', pause: 149, plan: 'current-plan.md', missingReads: 2, files: 3, denied: 1, gapMin: 149 }] } }])
  assert.equal(tagged.split('\n')[1], 'd,t2,false,,0,green,,,,1,CLI,ab12,reviewer,gap,tool_error,149,d,current-plan.md,2,3,1,149')
  const agent = lib.toCsv([{ dir: 'd', state: { log: [{ ts: 't3', struggled: false, streak: 0, kind: 'agent' }] } }])
  assert.equal(agent.split('\n')[1].split(',')[10], 'Agent')
  // The first ten columns keep their position: old exports and new ones line up.
  assert.deepEqual(tagged.split('\n')[0].split(',').slice(0, 10), ['project', 'timestamp', 'struggled', 'reason', 'streak', 'tests', 'rework', 'reedits', 'vote', 'quality'])
})

test('hooksStatus: not installed, installed per repo, outdated per-user copy', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-hs-'))
  const bundled = mkdtempSync(join(tmpdir(), 'eg-bundle-'))
  writeFileSync(join(bundled, 'effort-guard.mjs'), 'new')
  assert.equal(lib.hooksStatus(home, bundled).installed, false)
  const repo = mkdtempSync(join(tmpdir(), 'eg-repo-'))
  mkdirSync(join(repo, '.github', 'hooks'), { recursive: true })
  writeFileSync(join(repo, '.github', 'hooks', 'effort-guard.json'), '{}')
  assert.equal(lib.hooksStatus(home, bundled, [repo]).installed, true)
  mkdirSync(join(home, 'hooks'))
  writeFileSync(join(home, 'hooks', 'effort-guard.json'), '{}')
  mkdirSync(join(home, 'effort-guard'))
  writeFileSync(join(home, 'effort-guard', 'effort-guard.mjs'), 'old')
  assert.equal(lib.hooksStatus(home, bundled).outdated, true)
  writeFileSync(join(home, 'effort-guard', 'effort-guard.mjs'), 'new')
  assert.equal(lib.hooksStatus(home, bundled).outdated, false)
})

test('hooksStatus: only an older per-user copy is updated without asking', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-hsv-'))
  const bundled = mkdtempSync(join(tmpdir(), 'eg-bundlev-'))
  writeFileSync(join(bundled, 'effort-guard.mjs'), 'new')
  assert.equal(lib.hooksStatus(home, bundled, [], '0.21.0').autoUpdate, false, 'nothing installed')
  mkdirSync(join(home, 'hooks'))
  writeFileSync(join(home, 'hooks', 'effort-guard.json'), '{}')
  mkdirSync(join(home, 'effort-guard'))
  writeFileSync(join(home, 'effort-guard', 'effort-guard.mjs'), 'old')
  const status = version => {
    writeFileSync(join(home, 'effort-guard', 'package.json'), JSON.stringify({ type: 'module', version }))
    const { outdated, autoUpdate } = lib.hooksStatus(home, bundled, [], '0.21.0')
    return [outdated, autoUpdate]
  }
  assert.deepEqual(status(undefined), [true, true], 'installed before versions were recorded')
  assert.deepEqual(status('0.20.10'), [true, true])
  assert.deepEqual(status('0.21.0'), [true, false], 'local build: only offered')
  assert.deepEqual(status('0.100.0'), [false, false], 'never downgraded')
  writeFileSync(join(home, 'effort-guard', 'effort-guard.mjs'), 'new')
  assert.deepEqual(status('0.20.10'), [false, false], 'same code')
})

test('the hooks bundled in the extension install and run', async () => {
  const { execFileSync } = await import('node:child_process')
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  execFileSync(process.execPath, [join(root, 'scripts', 'bundle-hooks.mjs')])
  const home = mkdtempSync(join(tmpdir(), 'eg-inst-'))
  execFileSync(process.execPath, [join(root, 'vscode-extension', 'hooks', 'scripts', 'install.mjs'), '--user'], { env: { ...process.env, COPILOT_HOME: home } })
  assert.equal(lib.hooksStatus(home, join(root, 'vscode-extension', 'hooks', 'src')).outdated, false)
  const installed = JSON.parse(readFileSync(join(home, 'effort-guard', 'package.json'), 'utf8'))
  assert.equal(installed.version, JSON.parse(readFileSync(join(root, 'vscode-extension', 'package.json'), 'utf8')).version)
  const out = execFileSync(process.execPath, [join(home, 'effort-guard', 'effort-guard.mjs'), 'selftest'], { env: { ...process.env, COPILOT_HOME: home } }).toString()
  assert.match(out, /^ok/)
})

test('shared fixtures: result quality matches the hooks and the IntelliJ plugin', async () => {
  const hooks = await import('../src/quality.mjs')
  for (const c of shared.quality.entries) {
    assert.equal(lib.qualityOf(c.entry), c.quality, JSON.stringify(c.entry))
    assert.equal(hooks.qualityOf(c.entry), c.quality, JSON.stringify(c.entry))
  }
  for (const c of shared.quality.summaries) {
    for (const q of [lib.qualitySummary(c.log), hooks.qualitySummary(c.log)]) {
      assert.deepEqual([q.score, q.level, q.rated], [c.score, c.level, c.rated], JSON.stringify(c.log))
    }
  }
})

test('quality in the panel and votes on the last turn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-vote-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ streak: 0, turn: {}, log: [{ ts: 't', struggled: false, tests: 'red' }] }))
  assert.equal(lib.voteLast(dir, 'up'), 'up')
  let state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state.log[0].vote, 'up')
  const html = lib.renderHtml(lib.computeView(state))
  assert.match(html, /Good 100%/)
  assert.match(html, /data-msg="vote-up" class="secondary on"/)
  assert.equal(lib.voteLast(dir, 'up'), null, 'same vote again removes it')
  assert.deepEqual(readdirSync(dir), ['state.json'], 'no lock or temp file left')
  state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.match(lib.computeView(state).tooltip, /Result quality: 50% \(fair\)/)
})

test('Chat and CLI lanes are shown side by side; the main view follows the lane that struggles', () => {
  const state = {
    threshold: 3, calmThreshold: 8, streak: 0, calm: 1, turn: { struggled: false }, log: [],
    lane: 'cli',
    lanes: {
      chat: { streak: 3, calm: 0, turn: { struggled: true, reason: 'tool_error' }, last: '2026-11-13T10:00:00.000Z' },
      cli: { streak: 0, calm: 1, turn: { struggled: false }, last: '2026-11-13T10:05:00.000Z' },
    },
  }
  const view = lib.computeView(state)
  assert.equal(view.level, 'warn')
  assert.equal(view.streak, 3)
  assert.equal(view.kind, 'Chat')
  assert.deepEqual(view.lanes.map(l => `${l.label}:${l.streak}:${l.level}`), ['Chat:3:warn', 'CLI:0:ok'])
  assert.match(view.tooltip, /Chat: 3\/3 in a row, current turn struggling/)
  const html = lib.renderHtml(view, Date.parse('2026-11-13T10:06:00.000Z'))
  assert.match(html, /Chat and CLI/)
  assert.match(html, /last hook 1 min ago/)
})

test('the GitHub Copilot app has its own App lane, session kind and channel row', () => {
  const state = {
    threshold: 3, calmThreshold: 8, streak: 0, calm: 1, turn: { struggled: false }, lane: 'app',
    log: [{ ts: '2026-11-30T10:00:00.000Z', struggled: true, reason: 'tool_error', kind: 'app' }, { ts: '2026-11-30T10:01:00.000Z', struggled: false, kind: 'cli' }],
    lanes: {
      cli: { streak: 0, calm: 1, turn: { struggled: false }, last: '2026-11-30T10:01:00.000Z' },
      app: { streak: 1, calm: 0, turn: { struggled: true, reason: 'tool_error' }, last: '2026-11-30T10:00:00.000Z' },
    },
  }
  const view = lib.computeView(state)
  assert.deepEqual(view.lanes.map(l => l.label), ['CLI', 'App'])
  assert.equal(lib.sessionKind('copilot-app'), 'App')
  assert.deepEqual(view.channels.filter(c => c.turns).map(c => c.label), ['CLI', 'App'])
  const html = lib.renderHtml(view, Date.parse('2026-11-30T10:06:00.000Z'))
  assert.match(html, /CLI and App/)
  assert.doesNotMatch(html, /No Chat turn in this folder yet/)
})

test('reset from the extension clears both lanes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-ext-lanes-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ turn: { struggled: true }, streak: 2, log: [], lanes: { chat: { streak: 2, turn: { struggled: true } }, cli: { streak: 1 } } }))
  const next = lib.resetProject(dir)
  assert.equal(next.lanes.chat.streak, 0)
  assert.equal(next.lanes.cli.streak, 0)
  assert.equal(next.lanes.chat.turn.struggled, false)
})

// --- Review of 2026-11-16 ------------------------------------------------------------

test('hooksStatus: a change in any bundled module is outdated, CRLF copies are not', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-hs2-'))
  const bundled = mkdtempSync(join(tmpdir(), 'eg-bundle2-'))
  mkdirSync(join(home, 'hooks'))
  writeFileSync(join(home, 'hooks', 'effort-guard.json'), '{}')
  mkdirSync(join(home, 'effort-guard'))
  for (const dir of [bundled, join(home, 'effort-guard')]) {
    writeFileSync(join(dir, 'effort-guard.mjs'), 'a\nb\n')
    writeFileSync(join(dir, 'detect.mjs'), 'one\n')
  }
  assert.equal(lib.hooksStatus(home, bundled).outdated, false)
  writeFileSync(join(home, 'effort-guard', 'effort-guard.mjs'), 'a\r\nb\r\n')
  assert.equal(lib.hooksStatus(home, bundled).outdated, false, 'line endings only')
  writeFileSync(join(bundled, 'detect.mjs'), 'two\n')
  assert.equal(lib.hooksStatus(home, bundled).outdated, true, 'detect.mjs changed')
  writeFileSync(join(bundled, 'detect.mjs'), 'one\n')
  writeFileSync(join(bundled, 'new.mjs'), 'x\n')
  assert.equal(lib.hooksStatus(home, bundled).outdated, true, 'a module the installed copy does not have')
})

test('shouldNotify: Chat and CLI taking turns do not repeat the warning', () => {
  const st = (top, chat, cli) => ({ streak: top, threshold: 3, lanes: { chat: { streak: chat }, cli: { streak: cli } } })
  const seq = [st(3, 3, 0), st(0, 3, 0), st(3, 3, 0), st(0, 3, 0), st(1, 3, 1)]
  assert.deepEqual(seq.slice(1).map((c, i) => lib.shouldNotify(seq[i], c)), [null, null, null, null])
  assert.equal(lib.shouldNotify(st(1, 3, 2), st(3, 3, 3)), 'warn')
})

test('resetProject and voteLast read a state file that starts with a BOM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-bom-'))
  writeFileSync(join(dir, 'state.json'), '﻿' + JSON.stringify({ streak: 2, turn: {}, log: [{ ts: 'x', struggled: true }] }))
  assert.equal(lib.voteLast(dir, 'up'), 'up')
  assert.equal(lib.resetProject(dir).streak, 0)
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp') || f.endsWith('.lock')), false)
})

test('byChannel splits the log into Chat, CLI and turns from before the split', () => {
  const log = [
    { ts: '2026-11-10T10:00:00Z', struggled: true, reason: 'tool_error' },
    { ts: '2026-11-16T10:00:00Z', struggled: false, kind: 'cli', tests: 'green' },
    { ts: '2026-11-16T10:05:00Z', struggled: true, reason: 'exit_code', kind: 'cli' },
    { ts: '2026-11-16T10:10:00Z', struggled: false, kind: 'chat' },
    { ts: '2026-11-16T10:15:00Z', struggled: true, reason: 'exit_code', kind: 'agent' },
  ]
  const by = Object.fromEntries(lib.byChannel(log).map(c => [c.kind, c]))
  assert.deepEqual([by.agent.turns, by.chat.turns, by.cli.turns, by.unknown.turns], [1, 1, 2, 1])
  assert.equal(by.agent.label, 'Agent')
  assert.equal(by.cli.rate, 50)
  assert.equal(by.chat.rate, 0)
  assert.equal(by.cli.reasons[0].reason, 'exit_code')
  assert.equal(lib.computeView({ streak: 0, turn: {}, log }).channels.length, 5)
})

test('the panel shows a channel table, and says calmly that all turns are CLI when Chat has none', () => {
  const only = lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: [{ ts: '2026-11-16T10:00:00Z', struggled: false, kind: 'cli' }] }))
  assert.match(only, /By channel/)
  assert.match(only, /No Agent or Chat turn in this folder yet/)
  assert.doesNotMatch(only, /<th>Chat<\/th>/)
  const both = lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: [{ ts: '2026-11-16T10:00:00Z', struggled: false, kind: 'cli' }, { ts: '2026-11-16T10:01:00Z', struggled: true, kind: 'chat', reason: 'tool_error' }] }))
  assert.doesNotMatch(both, /No Agent or Chat turn in this folder yet/)
  const agent = lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: [{ ts: '2026-11-16T10:00:00Z', struggled: false, kind: 'cli' }, { ts: '2026-11-16T10:01:00Z', struggled: false, kind: 'agent' }] }))
  assert.doesNotMatch(agent, /No Agent or Chat turn/)
  assert.match(agent, /<th>Agent<\/th>/)
})

test('the agent window (copilot@vscode) is the Agent lane, the classic Chat stays Chat', () => {
  assert.equal(lib.sessionKind('copilot@vscode'), 'Agent')
  assert.equal(lib.sessionKind('vscode-chat'), 'Chat')
  const state = { streak: 0, turn: {}, log: [], lanes: { agent: { streak: 2, turn: {}, last: '2026-12-02T10:00:00Z' }, cli: { streak: 0, turn: {}, last: '2026-12-02T09:00:00Z' } } }
  const view = lib.computeView(state)
  assert.deepEqual(view.lanes.map(l => l.label), ['Agent', 'CLI'])
  assert.match(lib.renderHtml(view), /<h4>Agent and CLI<\/h4>/)
})

test('a long pause inside a turn is marked in the timeline, not hidden', () => {
  assert.equal(lib.minutesText(149), '2h29m')
  assert.equal(lib.minutesText(45), '45 min')
  const log = [{ ts: 't1', struggled: false }, { ts: 't2', struggled: false, pause: 149 }]
  const view = lib.computeView({ streak: 0, turn: {}, log })
  assert.deepEqual(view.pauses, [0, 149])
  const html = lib.renderHtml(view)
  assert.match(html, /class="dot good pause" title="Pause or PC asleep: 2h29m/)
  assert.match(html, /pause or PC asleep inside the turn \(2h29m\)\. Not counted as work/)
  assert.doesNotMatch(lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: [log[0]] })), /Dashed outline/)
})

test('queue worktrees: a `<folder>-agent` sibling or an agent/queue-* worktree shows its sessions in the panel', () => {
  const base = mkdtempSync(join(tmpdir(), 'eg-q-'))
  const main = join(base, 'register-temporary-layer')
  const sibling = join(base, 'register-temporary-layer-agent')
  const other = join(base, 'elsewhere', 'q2')
  const plain = join(base, 'feature-wt')
  for (const d of [main, sibling, other, plain]) mkdirSync(d, { recursive: true })
  // Two linked worktrees in .git/worktrees: one on an agent/queue branch, one not.
  for (const [name, dir, head] of [['q2', other, 'ref: refs/heads/agent/queue-7'], ['feature', plain, 'ref: refs/heads/feature/x']]) {
    const meta = join(main, '.git', 'worktrees', name)
    mkdirSync(meta, { recursive: true })
    writeFileSync(join(meta, 'gitdir'), join(dir, '.git') + '\n')
    writeFileSync(join(meta, 'HEAD'), head + '\n')
  }
  const wts = lib.queueWorktrees(main)
  assert.deepEqual(wts.map(w => w.name).sort(), ['q2', 'register-temporary-layer-agent'])
  assert.equal(wts.find(w => w.name === 'q2').branch, 'agent/queue-7')
  const projects = [
    { dir: 'a', state: { cwd: main, sessions: [{ source: 'cli@vscode', id: 'main1', last: '2026-12-02T10:00:00Z' }] } },
    { dir: 'b', state: { cwd: sibling, sessions: [{ source: 'copilot@vscode', id: 'q1', last: '2026-12-02T11:00:00Z' }] } },
    { dir: 'c', state: { cwd: join(other, 'sub'), sessions: [{ source: 'cli', id: 'q2s', last: '2026-12-02T09:00:00Z' }] } },
    { dir: 'd', state: { cwd: plain, sessions: [{ source: 'cli', id: 'nope', last: '2026-12-02T12:00:00Z' }] } },
  ]
  const queue = lib.queueSessions(projects, wts)
  assert.deepEqual(queue.map(x => [x.id, x.kind, x.name]), [['q1', 'Agent', 'register-temporary-layer-agent'], ['q2s', 'CLI', 'q2']])
  const view = lib.computeView(projects[0].state)
  view.queue = queue
  const html = lib.renderHtml(view, Date.parse('2026-12-02T12:00:00Z'))
  assert.match(html, /Sessions in this folder and its queue/)
  assert.match(html, /Agent \/ q1 <span class="tag" title="[^"]*">queue \u00b7 register-temporary-layer-agent<\/span>/)
  assert.match(html, /Queue sessions run in their own worktree/)
  assert.deepEqual(lib.queueWorktrees(join(base, 'missing')), [])
  // "last hook" of a lane counts the queue worktree's activity too (the queue has its own state).
  const lanesOf = last => ({ turn: { struggled: false }, streak: 0, calm: 1, last })
  const mainState = { cwd: main, threshold: 3, lanes: { cli: lanesOf('2026-12-02T10:00:00Z'), agent: lanesOf('2026-12-02T11:30:00Z') } }
  const queueProjects = [
    { dir: 'a', state: mainState },
    { dir: 'b', state: { cwd: sibling, lanes: { cli: lanesOf('2026-12-02T11:46:00Z'), agent: lanesOf('2026-12-02T09:00:00Z') } } },
    { dir: 'd', state: { cwd: plain, lanes: { cli: lanesOf('2026-12-02T12:00:00Z') } } },
  ]
  const merged = lib.withQueueActivity(lib.computeView(mainState), queueProjects, wts)
  const byKind = Object.fromEntries(merged.lanes.map(l => [l.kind, l]))
  assert.equal(byKind.cli.last, '2026-12-02T11:46:00Z')
  assert.equal(byKind.cli.viaQueue, true)
  assert.equal(byKind.agent.last, '2026-12-02T11:30:00Z', 'an older queue hook changes nothing')
  assert.equal(byKind.agent.viaQueue, undefined)
  assert.match(lib.renderHtml(merged, Date.parse('2026-12-02T12:00:00Z')), /last hook 14 min ago \(queue\)/)
})

test('payload capture: the flag file switches the hooks, the summary command runs the hook script', async () => {
  const { execFileSync } = await import('node:child_process')
  const home = mkdtempSync(join(tmpdir(), 'eg-cap-'))
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  execFileSync(process.execPath, [join(root, 'scripts', 'install.mjs'), '--user'], { env: { ...process.env, COPILOT_HOME: home } })
  assert.equal(lib.captureOn(home), false)
  const hook = (cwd, payload) => execFileSync(process.execPath, [join(home, 'effort-guard', 'effort-guard.mjs'), 'tool'], { env: { ...process.env, COPILOT_HOME: home, EFFORT_GUARD_DEBUG: '' }, input: JSON.stringify({ cwd, ...payload }), encoding: 'utf8' })
  const folder = mkdtempSync(join(tmpdir(), 'eg-cap-proj-'))
  hook(folder, { sessionId: 's1', toolName: 'read_file', toolArgs: '{}' })
  const project = lib.readProjects(home)[0]
  assert.equal(readdirSync(project.dir).includes('payloads.jsonl'), false, 'capture is off')
  lib.setCapture(home, true)
  assert.equal(lib.captureOn(home), true)
  hook(folder, { sessionId: 's1', toolName: 'run_in_terminal', toolArgs: '{"command":"echo SECRETVALUE"}', toolResult: { resultType: 'success', textResultForLlm: 'SECRETVALUE' } })
  assert.equal(readdirSync(project.dir).includes('payloads.jsonl'), true, 'capture is on without any environment variable')
  const cmd = lib.payloadSummaryCommand(home, null, project.dir)
  const out = execFileSync(process.execPath, cmd.args, { env: { ...process.env, ...cmd.env }, encoding: 'utf8' })
  assert.match(out, /run_in_terminal/)
  assert.match(out, /source=vscode-chat/)
  assert.doesNotMatch(out, /SECRETVALUE/, 'field names and types only')
  lib.setCapture(home, false)
  assert.equal(lib.captureOn(home), false)
  assert.equal(lib.payloadSummaryCommand(home, null, project.dir) !== null, true)
  assert.equal(lib.payloadSummaryCommand(mkdtempSync(join(tmpdir(), 'eg-none-')), null, project.dir), null)
})

test('the panel offers the capture switch and the summary button', () => {
  const html = lib.renderHtml({ ...lib.computeView({ streak: 0, turn: {}, log: [] }), capture: false })
  assert.match(html, /Capture payloads/)
  assert.match(html, /data-msg="payloads"/)
  assert.match(lib.renderHtml({ ...lib.computeView({ streak: 0, turn: {}, log: [] }), capture: true }), /Stop capturing payloads/)
})

test('withHookLocation adds the hooks folder once and keeps the others', async () => {
  const { createRequire } = await import('node:module')
  const lib = createRequire(import.meta.url)('../vscode-extension/lib.js')
  assert.deepEqual(lib.withHookLocation(undefined, 'C:\\Users\\a\\.copilot\\hooks'), { 'C:\\Users\\a\\.copilot\\hooks': true })
  const cur = { '.github/hooks': true, 'c:/users/a/.copilot/hooks/': false }
  assert.deepEqual(lib.withHookLocation(cur, 'C:\\Users\\a\\.copilot\\hooks'), { '.github/hooks': true, 'c:/users/a/.copilot/hooks/': true })
})

test('CSV group: a queue worktree is grouped with its project', () => {
  const base = mkdtempSync(join(tmpdir(), 'eg-grp-'))
  const main = join(base, 'register-temporary-layer')
  const sibling = join(base, 'register-temporary-layer-agent')
  const linked = join(base, 'wt', 'queue-2')
  for (const d of [main, sibling, linked]) mkdirSync(d, { recursive: true })
  writeFileSync(join(linked, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'queue-2')}\n`)
  assert.equal(lib.projectGroup(main), main)
  assert.equal(lib.projectGroup(sibling), main)
  assert.equal(lib.projectGroup(linked), main)
  assert.equal(lib.projectGroup(join(base, 'lonely-agent')), join(base, 'lonely-agent'), 'no project next to it: its own group')
  const csv = lib.toCsv([{ dir: 'x', state: { cwd: sibling, log: [{ ts: 't', struggled: false, streak: 0 }] } }])
  assert.equal(csv.trim().split('\n')[1].split(',').at(-6), main)
})

test('C 9/12: a pause inside a turn is named in the panel with its lane, agent and session', () => {
  // Row 2026-12-09T14:30:04Z cli-context-updater d6da09e9 pause_min=128.
  const log = [{ ts: '2026-12-09T13:00:00Z', struggled: false, kind: 'cli', session: 'aaaa0001' }, { ts: '2026-12-09T14:30:04Z', struggled: false, streak: 0, kind: 'cli', session: 'd6da09e9', agent: 'cli-context-updater', pause: 128 }]
  const view = lib.computeView({ streak: 0, threshold: 3, turn: {}, log })
  assert.deepEqual(view.pausedTurns, [{ ts: '2026-12-09T14:30:04Z', kind: 'CLI', session: 'd6da09e9', agent: 'cli-context-updater', pause: 128 }])
  const html = lib.renderHtml(view)
  assert.match(html, /<h4>Pauses inside turns<\/h4>/)
  assert.match(html, /<li><b>pause 2h08m<\/b> \u00b7 CLI \u00b7 cli-context-updater \u00b7 d6da09e9 <span class="muted">turn ended \d\d\/12 \d\d:\d\d<\/span><\/li>/)
  assert.match(html, /it is not the agent's work/)
  assert.doesNotMatch(lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: log.slice(0, 1) })), /Pauses inside turns/)
})

test('by agent: turns, struggle rate, quality and causes, only for rows with an agent', () => {
  const log = [
    { ts: '2026-12-01T10:00:00Z', struggled: false },
    { ts: '2026-12-01T10:01:00Z', struggled: true, reason: 'tool_error', agent: 'implementer', tests: 'green' },
    { ts: '2026-12-01T10:02:00Z', struggled: false, agent: 'implementer' },
    { ts: '2026-12-01T10:03:00Z', struggled: false, agent: 'validator' },
  ]
  assert.deepEqual(lib.byAgent(log).map(a => [a.agent, a.turns, a.rate, a.quality.score, a.reasons.map(r => r.reason)]), [['implementer', 2, 50, 100, ['tool_error']], ['validator', 1, 0, null, []]])
  const view = lib.computeView({ streak: 0, turn: {}, log })
  assert.match(lib.renderHtml(view), /By agent[\s\S]*implementer/)
  assert.doesNotMatch(lib.renderHtml(lib.computeView({ streak: 0, turn: {}, log: [log[0]] })), /By agent/)
})

test('by agent reads the queue worktrees of the folder too', () => {
  const found = { dir: '/s/main', state: { cwd: '/p/app', log: [{ ts: '2026-12-01T10:00:00Z', struggled: false }] } }
  const queue = { dir: '/s/q', state: { cwd: '/p/app-agent', log: [{ ts: '2026-12-01T11:00:00Z', struggled: false, agent: 'implementer' }] } }
  const view = lib.withQueueAgents(lib.computeView(found.state), found, [found, queue], [{ folder: '/p/app-agent', name: 'app-agent' }])
  assert.deepEqual(view.agents.map(a => a.agent), ['implementer'])
  assert.match(lib.renderHtml(view), /queue worktrees/)
})

test('payload capture expires after 24 hours and the panel says when', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-home-'))
  lib.setCapture(home, true)
  const until = lib.captureExpiry(home)
  assert.ok(Math.abs(until - Date.now() - 24 * 3600000) < 60000)
  assert.match(lib.renderHtml({ ...lib.computeView({ streak: 0, turn: {}, log: [] }), capture: true, captureUntil: until }), /until \d\d\/\d\d \d\d:\d\d, then it switches itself off/)
  assert.equal(lib.captureOn(home, until + 1), false)
  assert.equal(existsSync(lib.captureFlag(home)), false)
})
