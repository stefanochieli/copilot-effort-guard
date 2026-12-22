// Regressions from the review of v0.20.11.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emptyState, run } from '../src/effort-guard.mjs'
import { isProbe } from '../src/benign.mjs'
import { ignoresExitCode } from '../src/detect.mjs'
import { redact } from '../src/redact.mjs'

const script = fileURLToPath(new URL('../src/effort-guard.mjs', import.meta.url))
const shell = (command, text, exitCode) => ({ toolName: 'bash', toolArgs: { command }, toolResult: { resultType: 'success', textResultForLlm: text, exitCode } })

test('a green Maven build is not a struggle because of words in its log', () => {
  let s = run('prompt', {}, emptyState(), 3).state
  s = run('tool', { toolName: 'edit', toolArgs: { path: 'A.java' } }, s, 3).state
  s = run('tool', shell('mvn test', 'WARN 3 failed login attempts\n[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS', 0), s, 3).state
  assert.equal(s.turn.struggled, false)
  s = run('tool', { toolName: 'edit', toolArgs: { path: 'A.java' } }, s, 3).state
  const row = run('prompt', {}, s, 3).state.log.at(-1)
  assert.equal(row.rework, undefined)
  assert.equal(row.cleared, undefined)
})

test('the exit code of the last command of a line decides whether it is an answer', () => {
  assert.ok(ignoresExitCode('cd src && grep -r foo .'))
  assert.ok(ignoresExitCode('cat app.log | grep ERROR'))
  assert.ok(!ignoresExitCode('npm test && grep ok out.log'))
  assert.ok(!ignoresExitCode('cat a | node filter.js'))
})

test('secrets in Java/Spring style variables, URLs and curl -u are redacted', () => {
  for (const [line, secret] of [
    ['SPRING_DATASOURCE_PASSWORD=Segreta123 mvn test', 'Segreta123'],
    ['export NPM_TOKEN=abc123def', 'abc123def'],
    ['client_secret=zzz999', 'zzz999'],
    ['JWT_SECRET_KEY=abcdef123', 'abcdef123'],
    ['PGPASSWORD=hunter2 psql', 'hunter2'],
    ['git clone https://bob:hunter2@host/x.git', 'hunter2'],
    ['curl -s -u admin:hunter2 http://x', 'hunter2'],
  ]) assert.ok(!redact(line).includes(secret), line)
  for (const line of ['mvn -U clean install', 'maxTokens=4096', 'git push -u origin main', 'http://localhost:4200/@vite/client']) assert.equal(redact(line), line)
})

test('a session ended hours later does not hide the pause before the next prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-gap-'))
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, EFFORT_GUARD_DIR: join(dir, 'st'), TERM_PROGRAM: 'x' }
  const hook = (event, payload = {}) => execFileSync(process.execPath, [script, event], { input: JSON.stringify({ cwd: dir, sessionId: 'sess-aaaa', ...payload }), env, stdio: ['pipe', 'pipe', 'ignore'] })
  const file = join(dir, 'st', 'state.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  hook('prompt', { timestamp: 1 })
  hook('failure', { toolName: 'bash', toolArgs: { command: 'x' }, error: 'boom' })
  hook('stop')
  const state = read()
  state.lanes.cli.last = new Date(Date.now() - 3 * 3600e3).toISOString()
  writeFileSync(file, JSON.stringify(state))
  hook('stop') // nothing left to close
  hook('end')
  hook('prompt', { timestamp: 2 })
  assert.equal(read().lanes.cli.turn.episode, 'gap')
  assert.equal(read().lanes.cli.streak, 0)
})

test("the panel Reset keeps the open turn's gap minutes", () => {
  const lib = createRequire(import.meta.url)('../vscode-extension/lib.js')
  const dir = mkdtempSync(join(tmpdir(), 'eg-reset-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ turn: { session: 'a', episode: 'gap', gapMin: 45 }, streak: 2, log: [], pendingRerun: 'mvn test' }))
  const next = lib.resetProject(dir)
  assert.equal(next.turn.gapMin, 45)
  assert.equal(next.pendingRerun, null)
})

test("this repository's hook file registers the same events as the installer", () => {
  const events = f => Object.keys(JSON.parse(readFileSync(f, 'utf8')).hooks).sort()
  const home = mkdtempSync(join(tmpdir(), 'eg-inst-'))
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/install.mjs', import.meta.url)), '--user'], { env: { ...process.env, COPILOT_HOME: home }, stdio: 'ignore' })
  assert.deepEqual(events(fileURLToPath(new URL('../.github/hooks/effort-guard.json', import.meta.url))), events(join(home, 'hooks', 'effort-guard.json')))
})

test('the daily history counts turns by local day', () => {
  const lib = createRequire(import.meta.url)('../vscode-extension/lib.js')
  const log = [{ ts: '2026-12-21T23:30:00Z', struggled: true }]
  const now = Date.parse('2026-12-22T09:00:00Z')
  assert.deepEqual(lib.dailyHistory(log, 2, now, 'Europe/Rome'), [{ day: '2026-12-21', turns: 0, struggling: 0 }, { day: '2026-12-22', turns: 1, struggling: 1 }])
  assert.equal(lib.dailyHistory(log, 2, now, 'UTC')[0].turns, 1)
  // Across the spring clock change every day appears once.
  assert.deepEqual(lib.dailyHistory([], 3, Date.parse('2026-03-29T22:30:00Z'), 'Europe/Rome').map(d => d.day), ['2026-03-28', '2026-03-29', '2026-03-30'])
})

test('a probe after cd is still a probe', () => {
  assert.ok(isProbe('cd web && ls dist'))
  assert.ok(!isProbe('cd web && node build.js'))
  assert.ok(!isProbe('npm test && ls out'))
})

test('installing into a folder that does not exist fails and creates nothing', () => {
  const target = join(mkdtempSync(join(tmpdir(), 'eg-typo-')), 'no-such-repo')
  assert.throws(() => execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/install.mjs', import.meta.url)), target], { stdio: 'ignore' }))
  assert.equal(existsSync(target), false)
})
