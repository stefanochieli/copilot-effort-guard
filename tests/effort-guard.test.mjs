import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyState, onTool, closeTurn, summary, readTool, resetState, touchSession, failureContext } from '../src/effort-guard.mjs'

const failingTest = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '2 failing' } }

test('reads camelCase and snake_case payloads', () => {
  assert.equal(readTool(failingTest).command, 'npm test')
  assert.equal(readTool({ tool_name: 'bash', tool_input: '{"command":"mvn test"}' }).command, 'mvn test')
})

test('a failing test run makes the turn a struggle; a clean one does not', () => {
  assert.equal(onTool(emptyState(), failingTest).turn.struggled, true)
  const clean = { ...failingTest, toolResult: { textResultForLlm: '12 passing' } }
  assert.equal(onTool(emptyState(), clean).turn.struggled, false)
})

test('warns once when the streak reaches the threshold and resets on a clean turn', () => {
  let state = emptyState()
  const warnings = []
  // Each prompt closes the previous turn, then the turn runs a failing test.
  for (let i = 0; i < 4; i++) {
    const c = closeTurn(state, 3)
    state = onTool(c.state, failingTest)
    if (c.warning) warnings.push(c.warning)
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /3 struggling turns/)

  const afterFourth = closeTurn(state, 3).state
  assert.equal(afterFourth.streak, 4)
  assert.equal(closeTurn(afterFourth, 3).state.streak, 0) // a turn with no failure resets it
})

test('the same command failing twice in a turn is a repeated_error', () => {
  const once = onTool(emptyState(), failingTest)
  assert.equal(onTool(once, failingTest).turn.reason, 'repeated_error')
})

test('failure events count even for non-shell tools', () => {
  const s = onTool(emptyState(), { toolName: 'edit' }, { failed: true })
  assert.equal(s.turn.reason, 'tool_error')
})

test('summary on an empty log', () => {
  assert.match(summary(emptyState()), /no turns logged/)
})

test('a postToolUse result with resultType "failure" counts as a tool error', () => {
  const s = onTool(emptyState(), { toolName: 'edit', toolResult: { resultType: 'failure', textResultForLlm: 'nope' } })
  assert.equal(s.turn.reason, 'tool_error')
})

import { normaliseEvent, run, warningOutput } from '../src/effort-guard.mjs'
import { execFileSync, execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('event names from the CLI and from VS Code map to the same events', () => {
  assert.equal(normaliseEvent('userPromptSubmitted'), 'prompt')
  assert.equal(normaliseEvent('UserPromptSubmit'), 'prompt')
  assert.equal(normaliseEvent('PostToolUse'), 'tool')
  assert.equal(normaliseEvent('errorOccurred'), 'failure')
  assert.equal(normaliseEvent('nope'), null)
})

test('the warning from the prompt hook is handed to the first tool event once', () => {
  let state = emptyState()
  let outputs = []
  for (let i = 0; i < 4; i++) {
    state = run('prompt', {}, state, 3).state
    const r = run('tool', failingTest, state, 3)
    state = r.state
    if (r.stdout) outputs.push(r.stdout)
  }
  assert.equal(outputs.length, 1)
  assert.match(outputs[0].hookSpecificOutput.additionalContext, /3 turns in a row/)
  assert.match(outputs[0].systemMessage, /3 struggling turns/)
  assert.equal(outputs[0].hookSpecificOutput.hookEventName, 'PostToolUse')
})

test('the model gets steps it can take, the person gets the effort/model advice', () => {
  let state = emptyState()
  const outputs = []
  for (let i = 0; i < 7; i++) {
    state = run('prompt', {}, state, 3).state
    const r = run('tool', failingTest, state, 3)
    state = r.state
    if (r.stdout) outputs.push(r.stdout)
  }
  assert.equal(outputs.length, 2)
  const [first, second] = outputs
  for (const o of outputs) {
    assert.doesNotMatch(o.additionalContext, /reasoning effort|more powerful model/)
    assert.equal(o.hookSpecificOutput.additionalContext, o.additionalContext)
  }
  assert.match(first.systemMessage, /reasoning effort/)
  assert.match(first.additionalContext, /re-read the first error.*hypothesis/)
  assert.match(second.systemMessage, /more powerful model/)
  assert.match(second.additionalContext, /stop editing.*ask how to proceed/)
  assert.doesNotMatch(second.additionalContext, /pull request/)
})

test('VS Code style payload (snake_case, hook_event_name) works end to end through the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, EFFORT_GUARD_THRESHOLD: '1', EFFORT_GUARD_DEBUG: '1' }
  const call = (payload, arg) =>
    execFileSync('node', ['src/effort-guard.mjs', ...(arg ? [arg] : [])], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  call({ hook_event_name: 'UserPromptSubmit' })
  call({ hook_event_name: 'PostToolUse', tool_name: 'run_in_terminal', tool_input: { command: 'mvn test' }, tool_response: 'BUILD FAILURE' })
  call({ hook_event_name: 'UserPromptSubmit' })
  const out = call({ hook_event_name: 'PostToolUse', tool_name: 'run_in_terminal', tool_input: { command: 'ls' }, tool_response: 'ok' })
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /1 turn in a row/)
  assert.match(JSON.parse(out).systemMessage, /1 struggling turns/)
  assert.equal(readFileSync(join(dir, 'payloads.jsonl'), 'utf8').trim().split('\n').length, 4)
})

test('selftest passes', () => {
  assert.match(execFileSync('node', ['src/effort-guard.mjs', 'selftest'], { encoding: 'utf8' }), /^ok/)
})

import { stateDir } from '../src/effort-guard.mjs'
import { homedir } from 'node:os'

test('a per-user install keeps state outside the project, one folder per cwd', () => {
  const self = join(homedir(), '.copilot', 'effort-guard', 'effort-guard.mjs')
  const a = stateDir('/work/a', self)
  assert.ok(a.startsWith(join(homedir(), '.copilot', 'effort-guard', 'state')))
  assert.notEqual(a, stateDir('/work/b', self))
  assert.equal(stateDir('/work/a', '/repo/src/effort-guard.mjs'), join('/work/a', '.effort-guard'))
})

test('every hook call leaves a line in events.log, doctor and status read it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir }
  const call = (arg, payload = {}) =>
    execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  call('prompt')
  call('tool', failingTest)
  const log = readFileSync(join(dir, 'events.log'), 'utf8')
  assert.match(log, /prompt struggled=false/)
  assert.match(log, /tool tool=bash struggled=true/)
  assert.match(call('doctor'), /Are the hooks running\?\n-+\n\s+\[ok\] last call/)
  assert.match(call('status'), /current turn struggling/)
})

import { formatDoctor, parseEventLine, baseName } from '../src/report.mjs'

test('doctor report: hooks running, warnings and projects are laid out readably', () => {
  const now = new Date('2026-11-02T14:30:00')
  const events = [
    '2026-11-02T14:27:19.547Z tool tool=read_file struggled=false streak=0 cwd=C:\\Users\\x\\proj',
    '2026-11-02T14:27:25.000Z WARNING effort-guard: 3 struggling turns in a row',
  ]
  const text = formatDoctor(
    {
      nodeVersion: 'v24.0.0',
      hooksFile: '/h/effort-guard.json',
      hooksFound: true,
      stateDir: '/s',
      stateExists: true,
      threshold: 3,
      debug: false,
      events,
      projects: [{ cwd: 'C:\\Users\\x\\proj', dir: '/s/a', turns: 38, struggling: 2, streak: 1, topReason: 'tool_error', updated: '2026-11-02T14:27:25.000Z' }],
    },
    now,
  )
  assert.match(text, /\[ok\] hooks file found/)
  assert.match(text, /read_file\s+ok\s+0\s+proj/)
  assert.match(text, /\[!!\].*3 struggling turns/)
  assert.match(text, /proj\s+38\s+2\s+1\/3\s+tool_error/)
})

test('doctor report: says what to do when no hook was called', () => {
  const text = formatDoctor({ nodeVersion: 'v1', hooksFile: 'f', hooksFound: false, stateDir: 's', stateExists: false, threshold: 3, debug: true, events: [], projects: [] })
  assert.match(text, /hooks file MISSING/)
  assert.match(text, /no hook call recorded yet/)
  assert.match(text, /no state recorded yet/)
})

test('event lines parse and folder names are extracted on Windows and POSIX paths', () => {
  assert.equal(parseEventLine('garbage'), null)
  assert.equal(parseEventLine('2026-11-02T14:27:19.547Z prompt struggled=true streak=2 cwd=/a/b').streak, 2)
  assert.equal(baseName('C:\\a\\b\\proj'), 'proj')
  assert.equal(baseName('/a/b/proj/'), 'proj')
})

import { readSession, hostEnv, sessionSource } from '../src/effort-guard.mjs'

test('readSession tells VS Code chat from the CLI and falls back to the terminal tab id', () => {
  assert.deepEqual(readSession({ session_id: 'abc-12345678', hook_event_name: 'PostToolUse' }, {}), { id: '12345678', source: 'vscode-chat' })
  assert.deepEqual(readSession({}, { WT_SESSION: 'aaaa-bbbb-cccc' }), { id: 't-bbbbcccc', source: 'cli' })
  assert.equal(readSession({}, { TERM_PROGRAM: 'vscode' }).source, 'cli@vscode')
  assert.deepEqual(readSession({}, {}), { id: '-', source: 'cli' })
  // VS Code chat reading the CLI-format hook file: camelCase id, but the event name or snake_case tool fields.
  assert.equal(readSession({ sessionId: 'x-87654321', hookEventName: 'PostToolUse' }, {}).source, 'vscode-chat')
  assert.equal(readSession({ sessionId: 'x', tool_name: 'run_in_terminal', tool_input: {} }, {}).source, 'vscode-chat')
  assert.equal(readSession({ sessionId: 'x', transcript_path: '/t.json', prompt: 'hi' }, {}).source, 'vscode-chat')
  // Spawned by the VS Code extension host, whatever the payload looks like.
  assert.equal(readSession({ sessionId: 'x', prompt: 'hi' }, { VSCODE_CRASH_REPORTER_PROCESS_TYPE: 'extensionHost' }).source, 'vscode-chat')
  assert.equal(readSession({ sessionId: 'x', prompt: 'hi' }, { ELECTRON_RUN_AS_NODE: '1' }).source, 'vscode-chat')
  // The CLI in a VS Code terminal stays CLI: documented CLI payloads have none of the chat fields.
  for (const f of ['docs-cli-userPromptSubmitted', 'docs-cli-postToolUse-success', 'docs-cli-postToolUseFailure']) {
    const p = JSON.parse(readFileSync(new URL(`./fixtures/${f}.json`, import.meta.url), 'utf8'))
    assert.equal(readSession(p, { TERM_PROGRAM: 'vscode' }).source, 'cli@vscode', f)
    assert.equal(readSession(p, { WT_SESSION: 'w', ELECTRON_RUN_AS_NODE: '1' }).source, 'cli', f)
  }
  for (const f of ['docs-vscode-UserPromptSubmit', 'docs-vscode-PostToolUse']) {
    const p = JSON.parse(readFileSync(new URL(`./fixtures/${f}.json`, import.meta.url), 'utf8'))
    assert.equal(readSession(p, { TERM_PROGRAM: 'vscode' }).source, 'vscode-chat', f)
  }
})

test('doctor report lists the sessions seen in the log, old log lines still parse', () => {
  const events = [
    '2026-11-02T14:00:00.000Z tool tool=bash struggled=false streak=0 session=t-bbbbcccc src=cli cwd=/w/a',
    '2026-11-02T14:01:00.000Z prompt struggled=false streak=0 session=12345678 src=vscode-chat cwd=/w/a',
    '2026-11-02T13:00:00.000Z tool tool=bash struggled=false streak=0 cwd=/w/old',
  ]
  const text = formatDoctor(
    { nodeVersion: 'v1', hooksFile: 'f', hooksFound: true, stateDir: 's', stateExists: true, threshold: 3, debug: false, events, projects: [] },
    new Date('2026-11-02T14:02:00'),
  )
  assert.match(text, /vscode-chat\s+12345678\s+a\s+1/)
  assert.match(text, /cli\s+t-bbbbcccc\s+a\s+1/)
  assert.match(text, /\?\s+-\s+old\s+1/)
})

const codeEdit = { toolName: 'edit', toolArgs: { path: 'src/A.java' }, toolResult: { resultType: 'success' } }
const greenTest = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { resultType: 'success', textResultForLlm: '5 passing' } }

test('a run of green code turns raises one calm notice, a struggling turn resets it', () => {
  let state = emptyState()
  const notices = []
  for (let i = 0; i < 6; i++) {
    state = onTool(onTool(state, codeEdit), greenTest)
    const r = run('prompt', {}, state, 3, new Date(), 3)
    state = r.state
    if (r.notice) notices.push(r.notice)
  }
  assert.equal(notices.length, 1)
  assert.match(notices[0], /lighter model/)
  state = onTool(state, failingTest)
  state = run('prompt', {}, state, 3, new Date(), 3).state
  assert.equal(state.calm, 0)
})

import { renderBar, levelOf } from '../src/report.mjs'

test('terminal bar: segments, level and optional colour', () => {
  assert.equal(levelOf({ streak: 0, threshold: 3 }), 'ok')
  assert.equal(levelOf({ streak: 1, threshold: 3 }), 'watch')
  assert.equal(levelOf({ streak: 3, threshold: 3 }), 'warn')
  assert.equal(levelOf({ streak: 0, calm: 8, calmThreshold: 8 }), 'calm')
  assert.equal(renderBar({ streak: 2, threshold: 3 }), 'effort [■■□] 2/3 WATCH')
  assert.match(renderBar({ streak: 3, threshold: 3 }), /STRUGGLING.*RAISE the thinking/)
  assert.match(renderBar({ streak: 6, threshold: 3 }), /STRUGGLING.*UPGRADE the model/)
  assert.match(renderBar({ streak: 0, calm: 9, calmThreshold: 8 }), /SMOOTH.*DOWNGRADE/)
  assert.ok(renderBar({ streak: 3, threshold: 3 }, { color: true }).includes('\x1b[31m'))
  assert.ok(!renderBar({ streak: 3, threshold: 3 }).includes('\x1b['))
})

test('status prints the bar line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir }
  const out = execFileSync('node', ['src/effort-guard.mjs', 'status'], { input: '{}', env, encoding: 'utf8' })
  assert.match(out, /^effort \[.*\] 0\/3 OK/)
})

test('struggling advice has two steps: more thinking at the threshold, a stronger model at twice the threshold', () => {
  let state = emptyState()
  const warnings = []
  for (let i = 0; i < 8; i++) {
    const c = closeTurn(state, 3)
    state = onTool(c.state, failingTest)
    if (c.warning) warnings.push(c.warning)
  }
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /Raise the thinking/)
  assert.match(warnings[1], /switch to a more powerful model/)
})

test('resetState clears streaks but keeps the log; touchSession keeps the latest sessions first', () => {
  const state = { ...emptyState(), streak: 3, calm: 9, log: [{ struggled: true }], pendingWarning: 'x', turn: { struggled: true, reason: 'tool_error', command: null } }
  const r = resetState(state)
  assert.equal(r.streak, 0)
  assert.equal(r.calm, 0)
  assert.equal(r.pendingWarning, null)
  assert.equal(r.turn.struggled, false)
  assert.equal(r.log.length, 1)
  let list = touchSession(undefined, { source: 'cli', id: 'a' })
  list = touchSession(list, { source: 'vscode-chat', id: 'b' })
  list = touchSession(list, { source: 'cli', id: 'a' })
  assert.deepEqual(list.map(x => x.id), ['a', 'b'])
})

// ---- review fixes -----------------------------------------------------------
// Fixtures in tests/fixtures are built from the documented schemas, NOT captured
// from a real Copilot session (see tests/fixtures/README.md).
import { promptKey, parseInput, validState, payloadCwd } from '../src/effort-guard.mjs'
import { existsSync, writeFileSync, mkdirSync } from 'node:fs'

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))

test('documented fixtures: CLI camelCase and VS Code snake_case give the same reading', () => {
  const cli = readTool(fixture('docs-cli-postToolUse-success'))
  assert.deepEqual([cli.tool, cli.command, cli.resultType, cli.text], ['bash', 'npm run ok', 'success', 'all passed'])
  const vs = readTool(fixture('docs-vscode-PostToolUse'))
  assert.deepEqual([vs.tool, vs.command, vs.text], ['run_in_terminal', 'npm test', 'FAIL src/a.test.js'])
  assert.equal(onTool(emptyState(), fixture('docs-vscode-PostToolUse')).turn.struggled, true)
  assert.equal(onTool(emptyState(), fixture('docs-cli-postToolUseFailure'), { failed: true }).turn.reason, 'tool_error')
})

test('errorOccurred counts only failed tool executions, not model or system errors', () => {
  assert.equal(onTool(emptyState(), fixture('docs-cli-errorOccurred-model'), { failed: true }).turn.struggled, false)
  assert.equal(onTool(emptyState(), fixture('docs-cli-errorOccurred-tool'), { failed: true }).turn.struggled, true)
})

test('the same prompt delivered twice (hook registered twice) closes the turn once', () => {
  const prompt = fixture('docs-cli-userPromptSubmitted')
  assert.equal(promptKey(prompt), 'sess-0001|1760000000000')
  assert.equal(promptKey({ hook_event_name: 'UserPromptSubmit' }), null)
  let state = emptyState()
  for (let i = 0; i < 6; i++) {
    const p = { ...prompt, timestamp: prompt.timestamp + i }
    state = run('prompt', p, state, 3).state
    state = run('prompt', p, state, 3).state // duplicate delivery
    state = run('tool', failingTest, state, 3).state
    state = run('tool', failingTest, state, 3).state
  }
  assert.equal(closeTurn(state, 3).state.streak, 6)
})

test('the delivered warning names the event it was delivered on', () => {
  const pending = { ...emptyState(), started: true, pendingWarning: 'W' }
  assert.equal(run('failure', { toolName: 'x' }, pending, 3).stdout.hookSpecificOutput.hookEventName, 'PostToolUseFailure')
  assert.equal(run('tool', { hook_event_name: 'PostToolUse' }, pending, 3).stdout.hookSpecificOutput.hookEventName, 'PostToolUse')
})

test('stdin with a BOM parses; invalid stdin is reported instead of silently dropped', () => {
  assert.deepEqual(parseInput('﻿{"a":1}').payload, { a: 1 })
  const bad = parseInput('{"a":')
  assert.deepEqual(bad.payload, {})
  assert.ok(bad.error)
})

test('state files: wrong shape is rejected, a corrupt one is moved aside and the hooks keep working', () => {
  assert.equal(validState({ turn: null, log: [] }), false)
  assert.equal(validState({ turn: {}, log: 'x' }), false)
  assert.equal(validState(emptyState()), true)
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir }
  const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  for (const bad of ['{"turn":{"struggled":tr', '{"log":"x","turn":null}']) {
    writeFileSync(join(dir, 'state.json'), bad)
    call({}, 'prompt')
    assert.equal(readFileSync(join(dir, 'state.json.bad'), 'utf8'), bad)
    assert.equal(validState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))), true)
  }
})

test('parallel hook processes do not lose updates or leave a lock behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir }
  const spawn = payload => new Promise(res => {
    const c = execFile('node', ['src/effort-guard.mjs', 'prompt'], { env }, () => res())
    c.stdin.end(JSON.stringify(payload))
  })
  return Promise.all(Array.from({ length: 8 }, (_, i) => spawn({ session_id: 's', timestamp: i }))).then(() => {
    assert.equal(existsSync(join(dir, 'state.json.lock')), false)
    const lines = readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n').filter(l => / prompt /.test(l))
    assert.equal(lines.length, 8)
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).log.length, 7) // first prompt only opens the first turn
  })
})

test('the payload cwd picks the state folder when it is a real directory', () => {
  assert.equal(payloadCwd({ cwd: tmpdir() }), tmpdir())
  assert.equal(payloadCwd({ cwd: '/no/such/dir-xyz' }), undefined)
  assert.equal(payloadCwd({}), undefined)
  const self = join(homedir(), '.copilot', 'effort-guard', 'effort-guard.mjs')
  assert.equal(stateDir(tmpdir(), self), stateDir(tmpdir() + '/', self))
})

test('the warning is written once to events.log even though it is handed over on a tool event', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, EFFORT_GUARD_THRESHOLD: '1' }
  const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  call({}, 'prompt')
  call(failingTest, 'tool')
  call({}, 'prompt')
  call(failingTest, 'tool')
  assert.equal(readFileSync(join(dir, 'events.log'), 'utf8').split('\n').filter(l => / WARNING /.test(l)).length, 1)
})

test('installer: repo install ignores the state in git, uninstall keeps the user state', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-home-'))
  const repo = mkdtempSync(join(tmpdir(), 'eg-repo-'))
  const env = { ...process.env, COPILOT_HOME: home }
  const install = (...a) => execFileSync('node', ['scripts/install.mjs', ...a], { env, encoding: 'utf8' })
  install(repo)
  install(repo)
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), '.effort-guard/\n')
  install(repo, '--uninstall')
  assert.equal(existsSync(join(repo, '.effort-guard-hooks')), false)
  install('--user')
  mkdirSync(join(home, 'effort-guard', 'state', 'abc'), { recursive: true })
  writeFileSync(join(home, 'effort-guard', 'state', 'abc', 'state.json'), '{}')
  install('--user', '--uninstall')
  assert.equal(existsSync(join(home, 'hooks', 'effort-guard.json')), false)
  assert.equal(existsSync(join(home, 'effort-guard', 'effort-guard.mjs')), false)
  assert.equal(existsSync(join(home, 'effort-guard', 'state', 'abc', 'state.json')), true)
})

test('doctor flags the hooks registered both as user file and in the repository', () => {
  const base = { nodeVersion: 'v22', hooksFile: '/h/effort-guard.json', hooksFound: true, stateDir: '/s', stateExists: true, threshold: 3, debug: false, events: [], projects: [] }
  assert.match(formatDoctor({ ...base, duplicateHooks: '/repo/.github/hooks/effort-guard.json' }), /\[!!\] hooks registered twice/)
  assert.doesNotMatch(formatDoctor({ ...base, duplicateHooks: null }), /registered twice/)
})

import { summarisePayloads } from '../src/effort-guard.mjs'

test('a shell command with a non-zero exit code is a struggle, except grep-like commands', () => {
  const ls = { toolName: 'powershell', toolArgs: { command: 'node build.js C:\\nope' }, toolResult: { resultType: 'success', textResultForLlm: 'not found\n<exited with exit code 2>' } }
  assert.equal(onTool(emptyState(), ls).turn.reason, 'exit_code')
  const grep = { toolName: 'bash', toolArgs: { command: 'grep x f' }, toolResult: { textResultForLlm: '<exited with exit code 1>' } }
  assert.equal(onTool(emptyState(), grep).turn.struggled, false)
  assert.equal(onTool(emptyState(), { toolName: 'bash', toolArgs: { command: 'make' }, toolResult: { exitCode: 0, textResultForLlm: 'ok' } }).turn.struggled, false)
})

test('red then green test run in the same turn is not a struggle (EFFORT_GUARD_RED_GREEN=0 disables)', () => {
  const red = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '2 failing' } }
  const green = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '12 passing' } }
  let s = onTool(onTool(emptyState(), red), green)
  assert.equal(s.turn.struggled, false)
  // a tool error that is not a test is not cleared by a green test
  s = onTool(onTool(emptyState(), { toolName: 'edit', toolResult: { resultType: 'failure' } }), green)
  assert.equal(s.turn.struggled, true)
  process.env.EFFORT_GUARD_RED_GREEN = '0'
  try {
    assert.equal(onTool(onTool(emptyState(), red), green).turn.struggled, true)
  } finally {
    delete process.env.EFFORT_GUARD_RED_GREEN
  }
})

test('summarisePayloads reports shapes, not values', () => {
  const line = JSON.stringify({ event: 'tool', payload: { toolName: 'bash', toolArgs: '{"command":"secret"}', toolResult: { resultType: 'success', textResultForLlm: 'x' } } })
  const [g] = summarisePayloads([line, line])
  assert.equal(g.count, 2)
  const stamped = e => JSON.stringify({ ts: e, event: 'prompt', payload: {} })
  assert.equal(summarisePayloads([stamped('2026-12-02T10:00:00Z'), stamped('2026-12-02T16:06:00Z')])[0].last, '2026-12-02T16:06:00Z', 'the last event of each group is shown')
  assert.match(g.argKeys, /command/)
  assert.equal(JSON.stringify(g).includes('secret'), false)
  const [h] = summarisePayloads([JSON.stringify({ event: 'prompt', source: 'vscode-chat', hostEnv: ['ELECTRON_RUN_AS_NODE'], payload: { sessionId: 'x' } })])
  assert.equal(h.source, 'vscode-chat')
  assert.equal(h.hostEnv, 'ELECTRON_RUN_AS_NODE')
})

import { projectConfig, thresholds } from '../src/effort-guard.mjs'

test('per-project thresholds come from .effort-guard.json in the folder or a parent; env wins', () => {
  const root = mkdtempSync(join(tmpdir(), 'eg-pc-'))
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, '.effort-guard.json'), JSON.stringify({ threshold: 5, calmThreshold: 12 }))
  const cfg = projectConfig(join(root, 'a', 'b'))
  assert.equal(cfg.threshold, 5)
  const rest = { gapMinutes: 30, resetOnSession: false }
  assert.deepEqual(thresholds({}, cfg), { threshold: 5, calmThreshold: 12, ...rest })
  assert.deepEqual(thresholds({ EFFORT_GUARD_THRESHOLD: '2' }, cfg), { threshold: 2, calmThreshold: 12, ...rest })
  assert.deepEqual(thresholds({}, { threshold: 'x', calmThreshold: 1 }), { threshold: 3, calmThreshold: 8, ...rest })
  assert.deepEqual(thresholds({}, { gapMinutes: 45, resetOnSessionChange: true }), { threshold: 3, calmThreshold: 8, gapMinutes: 45, resetOnSession: true })
  assert.equal(thresholds({ EFFORT_GUARD_GAP_MINUTES: '0', EFFORT_GUARD_RESET_ON_SESSION: '0' }, { gapMinutes: 45, resetOnSessionChange: true }).gapMinutes, 0)
  assert.equal(thresholds({ EFFORT_GUARD_RESET_ON_SESSION: '0' }, { resetOnSessionChange: true }).resetOnSession, false)
  writeFileSync(join(root, '.effort-guard.json'), '{broken')
  assert.deepEqual(projectConfig(root), {})
})

import { isEditTool, editedFiles, isTestFile, isCodeFile, qualityOf } from '../src/quality.mjs'

test('apply_patch string args: edited files come from the patch headers', () => {
  const patch = '*** Begin Patch\n*** Update File: src/A.js\n@@\n-a\n+b\n*** Add File: src/New.js\n+x\n*** End Patch'
  const t = readTool({ toolName: 'apply_patch', toolArgs: patch })
  assert.ok(isEditTool(t.tool))
  const files = editedFiles(t.args)
  assert.equal(files.length, 2)
  assert.equal(files[0], editedFiles({ path: 'src/a.js' })[0])
})

test('quality signals: last test outcome, re-edited files, rework on the closed turn', () => {
  const edit = f => ({ toolName: 'edit', toolArgs: { path: f }, toolResult: { resultType: 'success' } })
  const green = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '12 passing' } }
  const red = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '2 failing' } }
  assert.equal(isEditTool('replace_string_in_file'), true)
  assert.equal(isEditTool('read_file'), false)
  assert.equal(editedFiles({ filePath: 'src\\A.js' })[0], editedFiles({ path: './src/a.js' })[0])
  let s = emptyState()
  s = run('prompt', {}, s, 3).state
  s = run('tool', edit('a.js'), s, 3).state
  s = run('tool', red, s, 3).state
  s = run('tool', green, s, 3).state
  s = run('prompt', { prompt: 'next task' }, s, 3).state
  assert.equal(s.log.at(-1).tests, 'green')
  assert.equal(s.log.at(-1).struggled, false, 'red then green')
  assert.equal(s.log.at(-1).reedits, undefined)
  s = run('tool', edit('a.js'), s, 3).state
  s = run('tool', red, s, 3).state
  s = run('prompt', { prompt: 'non funziona, rifai' }, s, 3).state
  assert.equal(s.log.at(-1).reedits, 1)
  assert.equal(s.log.at(-1).rework, undefined, 'the prompt text alone marks nothing')
  // The next turn writes a.js again after that red turn: the red turn needed rework.
  s = run('tool', edit('a.js'), s, 3).state
  s = run('prompt', { prompt: 'ok' }, s, 3).state
  assert.equal(s.log.at(-2).rework, true)
  assert.equal(s.log.at(-1).rework, undefined)
  assert.equal(JSON.stringify(s).includes('a.js'), false, 'paths are not stored')
  assert.match(summary(s), /Result quality \d+%/)
})

test('hostEnv lists only variable names, never values', () => {
  assert.deepEqual(hostEnv({ ELECTRON_RUN_AS_NODE: '1', TERM_PROGRAM: 'vscode', SECRET: 'x', VSCODE_PID: '' }), ['ELECTRON_RUN_AS_NODE', 'TERM_PROGRAM'])
})

import { laneOf, laneView, mergeLane, resetState as resetLanes } from '../src/effort-guard.mjs'

test('Chat and CLI in the same folder keep separate turns and streaks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-lanes-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, EFFORT_GUARD_THRESHOLD: '5' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VSCODE_CRASH_REPORTER_PROCESS_TYPE
  const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', ...(arg ? [arg] : [])], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  const chatPrompt = { hook_event_name: 'UserPromptSubmit', session_id: 'chat-1', prompt: 'go' }
  const chatFail = { hook_event_name: 'PostToolUse', session_id: 'chat-1', tool_name: 'run_in_terminal', tool_input: { command: 'mvn test' }, tool_response: 'BUILD FAILURE' }
  const cliPrompt = { sessionId: 'cli-1', prompt: 'go' }
  const cliOk = { sessionId: 'cli-1', toolName: 'bash', toolArgs: { command: 'ls' }, toolResult: { resultType: 'success', textResultForLlm: 'ok' } }
  call(chatPrompt)
  call(chatFail) // the chat turn is struggling...
  call(cliPrompt, 'prompt') // ...and a CLI prompt in between must not close it
  call(cliOk, 'tool')
  call(chatPrompt) // closes the chat turn: chat streak 1
  call(cliPrompt, 'prompt') // closes the clean CLI turn
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state.lanes.chat.streak, 1)
  assert.equal(state.lanes.cli.streak, 0)
  assert.equal(state.lane, 'cli')
  const kinds = state.log.map(e => `${e.kind}:${e.struggled}`)
  assert.ok(kinds.includes('chat:true'), kinds.join(','))
  assert.ok(!kinds.includes('cli:true'), kinds.join(','))
  assert.match(call({}, 'summary'), /Chat: 1 in a row, CLI: 0 in a row/)
})

test('a state written before lanes goes to the first lane; reset clears every lane', () => {
  const legacy = { turn: { struggled: true, reason: 'tool_error', command: null }, streak: 2, calm: 0, log: [{ ts: 't', struggled: true, streak: 2 }], started: true }
  assert.equal(laneView(legacy, 'cli').streak, 2)
  const merged = mergeLane(legacy, 'cli', { ...laneView(legacy, 'cli'), streak: 3 })
  assert.equal(merged.lanes.cli.streak, 3)
  assert.equal(laneView(merged, 'chat').streak, 0)
  assert.equal(laneView(merged, 'chat').fresh, true)
  const both = mergeLane(merged, 'chat', { ...laneView(merged, 'chat'), streak: 1 })
  const r = resetLanes(both)
  assert.equal(r.lanes.cli.streak, 0)
  assert.equal(r.lanes.chat.streak, 0)
  assert.equal(laneOf('vscode-chat'), 'chat')
  assert.equal(laneOf('cli@vscode'), 'cli')
})

test('a new lane does not log an empty turn on its first prompt', () => {
  const s = { ...emptyState(), log: [{ ts: 'a', struggled: false, streak: 0, kind: 'cli' }], started: true }
  const chat = run('prompt', { prompt: 'start' }, laneView({ ...s, lanes: { cli: { streak: 0 } } }, 'chat'), 3, new Date(), 8, 'chat')
  assert.equal(chat.state.log.length, 1)
})

import { newEpisode, agentOf, run as runHook } from '../src/effort-guard.mjs'
import { errorRules, isBenignError, isMissingCommand, isProbe, BENIGN_ERRORS } from '../src/benign.mjs'

const failTool = (text, command = 'node app.js', exitCode = undefined) => ({ toolName: 'powershell', toolArgs: { command }, toolResult: { resultType: 'failure', textResultForLlm: text, ...(exitCode !== undefined ? { exitCode } : {}) } })
const viewFail = text => ({ toolName: 'view', toolArgs: { path: 'a.java' }, toolResult: { resultType: 'failure', textResultForLlm: text } })

test('a pause longer than gapMinutes starts a new episode: the streak restarts from zero', () => {
  const view = { ...emptyState(), streak: 2, calm: 0, pendingWarning: 'w', log: [{ ts: 'x', struggled: true, streak: 2 }] }
  const now = new Date('2026-11-13T09:12:00Z')
  const after = newEpisode(view, { last: '2026-11-12T09:57:00Z', now, gapMinutes: 30 })
  assert.equal(after.streak, 0)
  assert.equal(after.pendingWarning, null)
  assert.equal(after.episode, 'gap')
  assert.equal(after.gapMin, 1395, 'minutes of silence before the prompt')
  assert.equal(newEpisode(view, { last: '2026-11-13T08:50:00Z', now, gapMinutes: 30 }).gapMin, undefined)
  assert.equal(newEpisode(view, { last: '2026-11-13T08:50:00Z', now, gapMinutes: 30 }).streak, 2)
  assert.equal(newEpisode(view, { last: '2026-11-12T09:57:00Z', now, gapMinutes: 0 }).streak, 2, '0 turns it off')
  assert.equal(newEpisode(view, { last: undefined, now }).streak, 2)
  // The streak restarts before the turn left open across the pause is closed; the
  // `gap` mark goes on the turn that starts after the pause, with its session.
  const closed = runHook('prompt', { prompt: 'next' }, { ...after, turn: { struggled: true, reason: 'tool_error', command: 'x', session: 'old00001' } }, 3, now, 8, 'cli', { session: { id: 'new00001', source: 'cli' } })
  assert.equal(closed.state.log.at(-1).streak, 1)
  assert.equal(closed.state.log.at(-1).episode, undefined)
  assert.equal(closed.stderr, null)
  const next = runHook('prompt', { prompt: 'again' }, closed.state, 3, now, 8, 'cli', { session: { id: 'new00001', source: 'cli' } })
  assert.deepEqual([next.state.log.at(-1).episode, next.state.log.at(-1).session, next.state.log.at(-1).gapMin], ['gap', 'new00001', 1395])
})

test('a session change resets the streak only when resetOnSessionChange is on', () => {
  const view = { ...emptyState(), streak: 2, sessionId: 'aaa', log: [] }
  const now = new Date()
  assert.equal(newEpisode(view, { last: now.toISOString(), now, sessionId: 'bbb' }).streak, 2)
  const reset = newEpisode(view, { last: now.toISOString(), now, sessionId: 'bbb', resetOnSession: true })
  assert.equal(reset.streak, 0)
  assert.equal(reset.episode, 'session')
  assert.equal(reset.sessionId, 'bbb')
  assert.equal(newEpisode(view, { last: now.toISOString(), now, sessionId: '-', resetOnSession: true }).streak, 2, 'no id, no reset')
  assert.equal(newEpisode({ ...view, sessionId: undefined }, { now, sessionId: 'bbb', resetOnSession: true }).streak, 2, 'first session seen')
})

test('a turn whose last test/build run is green is not a struggle, whatever failed before', () => {
  let s = onTool(emptyState(), failTool('boom'))
  assert.equal(s.turn.struggled, true)
  s = onTool(s, { toolName: 'powershell', toolArgs: { command: 'mvn test' }, toolResult: { exitCode: 0, textResultForLlm: 'BUILD SUCCESS' } })
  assert.equal(s.turn.tests, 'green')
  const closed = closeTurn({ ...s, streak: 2, started: true, log: [{}] }, 3)
  assert.equal(closed.state.streak, 0)
  assert.equal(closed.state.log.at(-1).struggled, false)
  assert.equal(closed.state.log.at(-1).reason, null)
  assert.equal(closed.state.log.at(-1).cleared, 'tool_error')
  assert.equal(closed.warning, null)
  // A red last run still counts.
  const red = onTool(emptyState(), { toolName: 'bash', toolArgs: { command: 'mvn test' }, toolResult: { exitCode: 1, textResultForLlm: 'Tests run: 3, Failures: 1' } })
  assert.equal(closeTurn({ ...red, started: true, log: [{}] }, 3).state.streak, 1)
})

test('benign tool errors are not counted; real build and test failures still are', () => {
  for (const text of ['view_range out of bounds: file has 40 lines', 'File too large, not read', 'Permission to run this tool was denied.', 'Command refused by --deny-tool rule shell(git config)']) {
    const tool = text.startsWith('view') || text.startsWith('File') ? viewFail(text) : failTool(text, 'git config user.name x')
    assert.equal(onTool(emptyState(), tool).turn.struggled, false, text)
  }
  assert.equal(onTool(emptyState(), viewFail('ENOENT: no such file')).turn.struggled, true)
  // Repository list (.effort-guard.json "benignErrors").
  const rules = errorRules({ benignErrors: ['PLAN_MISMATCH', 42, ' '] })
  const plan = { toolName: 'powershell', toolArgs: { command: 'node validation-status.mjs read' }, toolResult: { textResultForLlm: 'PLAN_MISMATCH: step 3\n<exited with exit code 3>' } }
  assert.equal(onTool(emptyState(), plan).turn.reason, 'exit_code')
  assert.equal(onTool(emptyState(), plan, { rules }).turn.struggled, false)
  assert.equal(rules.benign.length, BENIGN_ERRORS.length + 1)
  // A test command that fails is never benign, even with a benign word in its output.
  const mvn = { toolName: 'bash', toolArgs: { command: 'mvn test' }, toolResult: { exitCode: 1, textResultForLlm: 'BUILD FAILURE PLAN_MISMATCH' } }
  assert.equal(onTool(emptyState(), mvn, { rules }).turn.struggled, true)
  assert.equal(isBenignError(''), false)
})

test('a missing command is forgiven once per turn, the second one counts', () => {
  const py = { toolName: 'powershell', toolArgs: { command: 'python x.py' }, toolResult: { textResultForLlm: 'Python non è stato trovato; eseguire senza argomenti\n<exited with exit code 9009>' } }
  let s = onTool(emptyState(), py)
  assert.equal(s.turn.struggled, false)
  assert.equal(s.turn.missing, true)
  s = onTool(s, py)
  assert.equal(s.turn.struggled, true)
  assert.equal(isMissingCommand('', 9009), true)
  assert.equal(isMissingCommand('bash: foo: command not found', 127), true)
  assert.equal(isMissingCommand('error', 1), false)
})

test('probe commands (does it exist?) do not count their exit code; the list is extendable', () => {
  const probe = command => ({ toolName: 'powershell', toolArgs: { command }, toolResult: { textResultForLlm: 'not there\n<exited with exit code 1>' } })
  assert.equal(onTool(emptyState(), probe('Get-ChildItem C:\\x -Recurse')).turn.struggled, false)
  assert.equal(onTool(emptyState(), probe('Test-Path foo')).turn.struggled, false)
  assert.equal(onTool(emptyState(), probe('javap -cp x A')).turn.struggled, true)
  assert.equal(onTool(emptyState(), probe('javap -cp x A'), { rules: errorRules({ probeCommands: ['javap'] }) }).turn.struggled, false)
  assert.equal(isProbe('./ls -la'), true)
  assert.equal(isProbe(''), false)
})

test('log entries carry the session and, when the host sends one, the agent', () => {
  assert.equal(agentOf({ agent: 'reviewer' }), 'reviewer')
  assert.equal(agentOf({ agent: { name: 'planner' } }), 'planner')
  assert.equal(agentOf({ subagent_type: 'implementation<x>' }), 'implementationx')
  assert.equal(agentOf({}), null)
  // An id is not a name (a sub-agent's agentId is a UUID).
  assert.equal(agentOf({ agentId: '57dba62b-87ca-478b-a7e5-1453f7669f49' }), null)
  assert.equal(agentOf({ agent_id: 'f7669f4957dba62b87ca' }), null)
  assert.equal(agentOf({ agent: { id: '57dba62b-87ca-478b-a7e5-1453f7669f49', name: 'reviewer' } }), 'reviewer')
  // The entry carries the session and agent of the prompt that OPENED the turn.
  let s = { ...emptyState(), started: true, log: [{}] }
  s = runHook('prompt', { prompt: 'go', agentName: 'validator' }, s, 3, new Date(), 8, 'cli', { session: { id: 'abc', source: 'cli' } }).state
  s = runHook('tool', failingTest, s, 3).state
  const out = runHook('prompt', { prompt: 'next' }, s, 3, new Date(), 8, 'cli', { session: { id: 'def', source: 'cli' } })
  assert.deepEqual([out.state.log.at(-1).kind, out.state.log.at(-1).session, out.state.log.at(-1).agent], ['cli', 'abc', 'validator'])
  assert.equal(out.state.turn.session, 'def')
  const anon = runHook('prompt', { prompt: 'go' }, { ...emptyState(), started: true, log: [{}], turn: { struggled: true, reason: 'tool_error', command: 'x' } }, 3, new Date(), 8, 'cli', { session: { id: '-', source: 'cli' } })
  assert.equal('session' in anon.state.log.at(-1), false)
})

test('queue: each agent keeps its own row, rework and re-edits never cross sessions', () => {
  const edit = path => ({ toolName: 'edit', toolArgs: { path }, toolResult: { resultType: 'success' } })
  const green = { toolName: 'powershell', toolArgs: { command: 'mvn test -Dtest=EventCobolMapperTest' }, toolResult: { resultType: 'success', textResultForLlm: '[INFO] Tests run: 134, Failures: 0\n[INFO] BUILD SUCCESS' } }
  const prompt = (state, id, text) => runHook('prompt', { prompt: text }, state, 3, new Date(), 8, 'cli', { session: { id, source: 'cli' } }).state
  const tool = (state, p) => runHook('tool', p, state, 3).state
  let s = { ...emptyState(), started: true }
  s = prompt(s, 'plan0001', 'scrivi il piano')
  s = tool(s, edit('docs/plan.md'))
  s = prompt(s, 'impl000a', 'implementa il piano; correggi gli errori di compilazione')
  s = tool(s, edit('docs/plan.md'))
  s = tool(s, edit('src/A.java'))
  s = tool(s, green)
  s = prompt(s, 'valid001', 'verifica e sistema se serve')
  s = prompt(s, 'next0001', 'go')
  const [plan, impl, valid] = s.log.slice(-3)
  assert.deepEqual([plan.session, impl.session, valid.session], ['plan0001', 'impl000a', 'valid001'])
  assert.equal(plan.rework, undefined, 'the implementation prompt is not a reaction to the planner')
  assert.equal(impl.rework, undefined, 'nor is the validator prompt to the implementation')
  assert.equal(impl.reedits, undefined, 'the plan touched by the planner is not a re-edit of the implementation')
  assert.equal(impl.tests, 'green', 'the green tests stay on the implementation row')
  assert.equal(valid.reedits, undefined)
  assert.equal(valid.tests, undefined)
  // In one session the same file written again after a red turn is rework of that turn.
  let t = { ...emptyState(), started: true }
  t = prompt(t, 'solo0001', 'aggiungi il mapper')
  t = tool(t, edit('src/A.java'))
  t = tool(t, { ...green, toolResult: { resultType: 'success', textResultForLlm: '[ERROR] Tests run: 2, Failures: 1\n[ERROR] BUILD FAILURE' } })
  t = prompt(t, 'solo0001', 'non funziona, correggi')
  t = tool(t, edit('src/A.java'))
  t = prompt(t, 'solo0001', 'ok grazie')
  assert.equal(t.log.at(-2).rework, true)
  assert.equal(t.log.at(-1).reedits, 1)
})

// --- Review of 2026-11-16 ------------------------------------------------------------
import { sameFile } from '../src/effort-guard.mjs'
import { exitCodeOf as exitCodeFrom } from '../src/detect.mjs'
import { symlinkSync, readdirSync } from 'node:fs'

test('a full log (500 turns) still tags the new turn with lane and session', () => {
  let s = { ...emptyState(), started: true }
  for (let i = 0; i < 503; i++) {
    s = runHook('prompt', { sessionId: 'a', timestamp: i, prompt: i === 502 ? 'non funziona, riprova' : 'next' }, s, 3, new Date(), 8, 'cli', { session: { id: 'abc', source: 'cli' } }).state
  }
  assert.equal(s.log.length, 500)
  assert.equal(s.log.at(-1).kind, 'cli')
  assert.equal(s.log.at(-1).session, 'abc')
})

test('the first prompt of a lane closes no turn, so a rework prompt marks nothing', () => {
  const old = { ts: 'x', struggled: false, reason: null, streak: 0 }
  const r = runHook('prompt', { prompt: 'riprova' }, { ...emptyState(), log: [old], fresh: true }, 3, new Date(), 8, 'cli')
  assert.equal(r.state.log.length, 1)
  assert.equal(r.state.log[0].rework, undefined)
})

test('failure events carry the message in `error`: benign and missing-command rules see it', () => {
  const fail = error => ({ toolName: 'view', toolArgs: '{}', error })
  assert.equal(readTool(fail('boom')).text, 'boom')
  assert.equal(readTool(fail({ message: 'boom', name: 'ToolError' })).text, 'boom')
  assert.equal(onTool(emptyState(), fail('view_range out of bounds'), { failed: true }).turn.struggled, false)
  assert.equal(onTool(emptyState(), fail('tool crashed'), { failed: true }).turn.struggled, true)
  const missing = { toolName: 'powershell', toolArgs: { command: 'python x.py' }, error: 'python was not found' }
  assert.equal(onTool(emptyState(), missing, { failed: true }).turn.struggled, false, 'first missing command of the turn is forgiven')
})

test('EFFORT_GUARD_RED_GREEN=0 also keeps a turn whose last test run is green as a struggle', () => {
  const turn = { struggled: true, reason: 'exit_code', command: 'x', tests: 'green' }
  assert.equal(closeTurn({ ...emptyState(), started: true, turn }, 3).state.streak, 0)
  process.env.EFFORT_GUARD_RED_GREEN = '0'
  try {
    assert.equal(closeTurn({ ...emptyState(), started: true, turn }, 3).state.streak, 1)
  } finally {
    delete process.env.EFFORT_GUARD_RED_GREEN
  }
})

test('exit code in the text: the last one printed wins', () => {
  assert.equal(exitCodeFrom({}, 'step 1 exited with exit code 1\nretry\nexit code: 0'), 0)
  assert.equal(exitCodeFrom({}, 'exit code 0\n...\nexited with exit code 2'), 2)
})

test('sameFile compares real paths (links), not spellings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-same-'))
  const file = join(dir, 'a.mjs')
  writeFileSync(file, '')
  assert.equal(sameFile(file, join(dir, '.', 'a.mjs')), true)
  assert.equal(sameFile(file, join(dir, 'b.mjs')), false)
  assert.equal(sameFile(undefined, file), false)
  if (process.platform !== 'win32') {
    symlinkSync(dir, `${dir}-link`)
    assert.equal(sameFile(file, join(`${dir}-link`, 'a.mjs')), true)
  }
})

test('read-only commands never move a state file they cannot parse', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-ro-'))
  writeFileSync(join(dir, 'state.json'), '{"turn":{"struggled":fal')
  const env = { ...process.env, EFFORT_GUARD_DIR: dir }
  for (const cmd of ['status', 'summary', 'doctor']) {
    execFileSync('node', ['src/effort-guard.mjs', cmd], { env, encoding: 'utf8' })
  }
  assert.equal(existsSync(join(dir, 'state.json')), true)
  assert.equal(existsSync(join(dir, 'state.json.bad')), false)
  // A hook, which holds the lock, still sets it aside and starts again.
  execFileSync('node', ['src/effort-guard.mjs', 'prompt'], { env, input: '{}', encoding: 'utf8' })
  assert.equal(existsSync(join(dir, 'state.json.bad')), true)
})

test('installer: an option in place of the folder is refused, every src module is copied', () => {
  assert.throws(() => execFileSync('node', ['scripts/install.mjs', '--help'], { encoding: 'utf8', stdio: 'pipe' }))
  const home = mkdtempSync(join(tmpdir(), 'eg-inst-'))
  execFileSync('node', ['scripts/install.mjs', '--user'], { env: { ...process.env, COPILOT_HOME: home }, encoding: 'utf8' })
  const src = readdirSync('src').filter(f => f.endsWith('.mjs')).sort()
  assert.deepEqual(readdirSync(join(home, 'effort-guard')).filter(f => f.endsWith('.mjs')).sort(), src)
})

test('VS Code tool names mark a payload as Chat even in the CLI format, and the session stays Chat', () => {
  const env = {}
  assert.equal(sessionSource({ sessionId: 's1', toolName: 'read_file', toolArgs: '{}' }, env), 'vscode-chat')
  assert.equal(sessionSource({ sessionId: 's1', toolName: 'bash', toolArgs: '{}' }, env), 'cli')
  assert.equal(sessionSource({ sessionId: 's1', prompt: 'x' }, env), 'cli', 'a prompt alone says nothing')
})

test('a session first seen as Chat keeps its prompts in the Chat lane (hook end to end)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-chat-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, TERM_PROGRAM: '', WT_SESSION: '', ELECTRON_RUN_AS_NODE: '' }
  const hook = (event, payload) => execFileSync('node', ['src/effort-guard.mjs', event], { env, input: JSON.stringify(payload), encoding: 'utf8' })
  hook('tool', { sessionId: 'chat-0001', toolName: 'read_file', toolArgs: '{}' })
  hook('prompt', { sessionId: 'chat-0001', timestamp: 1, prompt: 'next' })
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state.lane, 'chat')
  assert.deepEqual(Object.keys(state.lanes), ['chat'])
})

import { isCloud, cloudWarning, cloudReport } from '../src/effort-guard.mjs'

test('cloud agent: recognised from its sandbox variables, its own source', () => {
  assert.equal(isCloud({ COPILOT_AGENT_PROMPT: 'fix the build' }), true)
  assert.equal(isCloud({ GITHUB_COPILOT_API_TOKEN: 'x' }), true)
  assert.equal(isCloud({ TERM_PROGRAM: 'vscode' }), false)
  assert.equal(sessionSource({ sessionId: 's', toolName: 'bash' }, { COPILOT_AGENT_PROMPT: 'x' }), 'cloud')
  assert.equal(laneOf('cloud'), 'cli')
})

test('cloud agent: red runs in a row inside one turn give advice at the threshold and twice it', () => {
  const red = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { resultType: 'success', textResultForLlm: '2 failing' } }
  const green = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { resultType: 'success', textResultForLlm: '10 passing' } }
  let state = emptyState()
  const advice = []
  for (const p of [red, red, red, green, red, red, red, red, red, red]) {
    const r = run('tool', p, state, 3, new Date(), 8, 'cli', { cloud: true })
    state = r.state
    if (r.stdout) advice.push(`${state.turn.reds}:${r.progress.type}`)
  }
  assert.deepEqual(advice, ['3:progress', '3:progress', '6:progress'])
  assert.deepEqual([state.turn.runs, state.turn.redRuns, state.turn.maxReds], [10, 9, 6])
  // Outside the cloud the same runs give no advice inside the turn.
  let local = emptyState()
  for (const p of [red, red, red]) local = run('tool', p, local, 3).state
  assert.equal(run('tool', red, local, 3).stdout, null)
  assert.equal(cloudWarning({ turn: { reds: 3 } }, { turn: { reds: 3 } }, 3), null, 'once per run, not again on a non-test tool')
})

test('cloud agent: agentStop / sessionEnd print a progress line with the job report', () => {
  const state = { ...emptyState(), turn: { struggled: true, reason: 'test_failure_pattern', runs: 4, redRuns: 3, maxReds: 3, tests: 'red', files: ['a.js', 'b.js'] } }
  assert.equal(cloudReport(state), 'effort-guard (cloud): 4 test/build runs, 3 red, longest red streak 3, last red; 2 files edited; struggling (test_failure_pattern).')
  assert.match(cloudReport(emptyState()), /no test\/build run; 0 files edited; no open struggle/)
  assert.equal(run('stop', {}, state, 3, new Date(), 8, 'cli', { cloud: false }).progress, null)

  const dir = mkdtempSync(join(tmpdir(), 'eg-cloud-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, EFFORT_GUARD_THRESHOLD: '2', COPILOT_AGENT_PROMPT: 'fix it' }
  const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  const red = { sessionId: 's1', timestamp: 1, toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { resultType: 'success', textResultForLlm: '1 failing' } }
  call({ sessionId: 's1', timestamp: 0, prompt: 'fix it' }, 'prompt')
  assert.equal(call(red, 'tool'), '')
  const [progress, output] = call(red, 'tool').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(progress.type, 'progress')
  assert.match(output.additionalContext, /2 test\/build runs in a row failed/)
  const report = JSON.parse(call({ sessionId: 's1', timestamp: 2 }, 'stop').trim())
  assert.match(report.message, /^effort-guard \(cloud\): 2 test\/build runs, 2 red/)
  // Without the sandbox variables agentStop is a no-op.
  const quiet = execFileSync('node', ['src/effort-guard.mjs', 'stop'], { input: '{}', env: { ...process.env, EFFORT_GUARD_DIR: dir, COPILOT_AGENT_PROMPT: '', GITHUB_COPILOT_API_TOKEN: '' }, encoding: 'utf8' })
  assert.equal(quiet, '')
})

import { repoCopyShadowed } from '../src/effort-guard.mjs'


test('a repository copy steps aside locally when the per-user hooks are installed', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-home-'))
  const repoCopy = join(tmpdir(), 'repo', '.effort-guard-hooks', 'effort-guard.mjs')
  assert.equal(repoCopyShadowed(repoCopy, { COPILOT_HOME: home }), false, 'no user install')
  mkdirSync(join(home, 'hooks'), { recursive: true })
  writeFileSync(join(home, 'hooks', 'effort-guard.json'), '{}')
  assert.equal(repoCopyShadowed(repoCopy, { COPILOT_HOME: home }), true)
  assert.equal(repoCopyShadowed(join(home, 'effort-guard', 'effort-guard.mjs'), { COPILOT_HOME: home }), false, 'the user copy itself')
  assert.equal(repoCopyShadowed(repoCopy, { COPILOT_HOME: home, EFFORT_GUARD_REPO_HOOKS: '1' }), false)
})

test('a Copilot session of the VS Code Chat panel goes to the Agent lane, the terminal CLI to the CLI lane', () => {
  const tool = { sessionId: 's', toolName: 'edit', toolArgs: { path: 'a' } }
  // Shapes of Stefano's 2026-11-24 capture.
  assert.equal(sessionSource(tool, { COPILOT_CLI: '1', COPILOT_HOME: 'C:\\Users\\x\\.copilot' }), 'copilot@vscode')
  assert.equal(sessionSource(tool, { COPILOT_CLI: '1', TERM_PROGRAM: 'vscode' }), 'cli@vscode')
  assert.equal(sessionSource(tool, { COPILOT_CLI: '1', COPILOT_HOME: 'x', WT_SESSION: 'w' }), 'cli', 'a CLI in Windows Terminal stays CLI')
  assert.equal(sessionSource(tool, { COPILOT_CLI: '1' }), 'cli')
  assert.equal(laneOf('copilot@vscode'), 'agent')
  assert.equal(laneOf('vscode-chat'), 'chat', 'the classic Chat keeps its lane')
})

test('the GitHub Copilot app goes to its own App lane, even with TERM_PROGRAM=vscode', () => {
  const tool = { sessionId: 's', toolName: 'powershell', toolArgs: { command: 'ls' } }
  // Shape of Stefano's 2026-11-30 capture from the app.
  const app = { COPILOT_CLI: '1', TERM_PROGRAM: 'vscode', VSCODE_INJECTION: '1', COPILOT_WORKSPACE_NAME: 'r', COPILOT_WORKSPACE_PATH: 'C:\\r' }
  assert.equal(sessionSource(tool, app), 'copilot-app')
  assert.equal(laneOf('copilot-app'), 'app')
  assert.ok(hostEnv(app).includes('COPILOT_WORKSPACE_PATH'))
  assert.equal(sessionSource(tool, { ...app, COPILOT_AGENT_PROMPT: 'x' }), 'cloud')
})

test('rerun: the advice to the model carries the command that reruns only the failed tests', () => {
  const mvn = { toolName: 'powershell', toolArgs: { command: 'mvn -q test' }, toolResult: { textResultForLlm: '[ERROR]   FooTest.bar:42 expected: <1> but was: <2>\n[INFO] BUILD FAILURE' } }
  let state = emptyState()
  let out = null
  for (let i = 0; i < 4 && !out; i++) {
    state = run('prompt', {}, state, 3).state
    const r = run('tool', mvn, state, 3)
    state = r.state
    out = r.stdout
  }
  assert.match(out.additionalContext, /To rerun only the failed tests: mvn -q test "-Dtest=FooTest#bar"/)
  assert.doesNotMatch(out.systemMessage, /rerun/)
  assert.equal(state.pendingRerun, null)
})

test('rerun: a green run clears it, a token in the command is redacted', () => {
  const red = { toolName: 'bash', toolArgs: { command: 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 npx jest' }, toolResult: { textResultForLlm: 'FAIL src/a.spec.ts\nTests: 1 failed' } }
  let state = run('prompt', {}, emptyState(), 3).state
  state = run('tool', red, state, 3).state
  assert.ok(state.turn.rerun?.includes('src/a.spec.ts'))
  assert.doesNotMatch(JSON.stringify(state), /ghp_abcdefghijklmnop/)
  const green = { toolName: 'bash', toolArgs: { command: 'npx jest' }, toolResult: { textResultForLlm: 'Tests: 3 passed, 3 total' } }
  state = run('tool', green, state, 3).state
  assert.equal(state.turn.rerun, null)
})

test('rerun: the cloud advice inside the job carries it too', () => {
  const red = { toolName: 'bash', toolArgs: { command: 'pytest -q' }, toolResult: { textResultForLlm: 'FAILED tests/test_a.py::test_x - AssertionError\n1 failed' } }
  let state = run('prompt', {}, emptyState(), 3, new Date(), 8, 'cli', { cloud: true }).state
  let advice = null
  for (let i = 0; i < 3; i++) {
    const r = run('tool', red, state, 3, new Date(), 8, 'cli', { cloud: true })
    state = r.state
    advice = r.stdout?.additionalContext ?? advice
  }
  assert.match(advice, /re-read the first error.*To rerun only the failed tests: pytest tests\/test_a.py::test_x$/)
})

import { notePause, splitAgentLane, AGENT_SOURCES } from '../src/effort-guard.mjs'

test('notePause keeps the longest silence between tool events of a turn, in minutes', () => {
  const now = new Date('2026-12-02T12:00:00Z')
  const view = { turn: { struggled: false, reason: null, command: null }, streak: 0, log: [] }
  assert.equal(notePause(view, { last: '2026-12-02T11:45:00Z', now, minutes: 30 }), view, '15 min is not a pause')
  const paused = notePause(view, { last: '2026-12-02T09:31:00Z', now, minutes: 30 })
  assert.equal(paused.turn.pause, 149)
  assert.equal(notePause(paused, { last: '2026-12-02T11:00:00Z', now, minutes: 30 }).turn.pause, 149, 'a shorter pause does not replace a longer one')
  assert.equal(notePause(view, { last: null, now }), view)
  assert.equal(notePause(view, { last: '2026-12-02T01:00:00Z', now, minutes: 0 }), view, '0 switches it off')
  // The pause survives a failing tool and lands on the logged turn.
  const failed = onTool(paused, failingTest)
  assert.equal(failed.turn.pause, 149)
  const closed = closeTurn({ ...failed, started: true }, 3, now)
  assert.equal(closed.state.log.at(-1).pause, 149)
  assert.equal(closed.state.turn.pause, undefined, 'the next turn starts without it')
})

test('splitAgentLane moves the agent window out of the Chat lane, once', () => {
  assert.deepEqual(AGENT_SOURCES, ['copilot@vscode'])
  const state = {
    lane: 'chat',
    sessions: [{ source: 'copilot@vscode', id: 'abc' }, { source: 'cli@vscode', id: 'zzz' }],
    lanes: { chat: { streak: 2, sessionId: 'abc' }, cli: { streak: 0 } },
    log: [{ kind: 'chat', session: 'abc' }, { kind: 'chat', session: 'old' }, { kind: 'cli', session: 'zzz' }],
  }
  const next = splitAgentLane(state)
  assert.deepEqual(Object.keys(next.lanes).sort(), ['agent', 'cli'])
  assert.equal(next.lanes.agent.streak, 2)
  assert.equal(next.lane, 'agent')
  assert.deepEqual(next.log.map(e => e.kind), ['agent', 'chat', 'cli'], 'unknown sessions stay where they were')
  assert.deepEqual(splitAgentLane(next), next)
  // A classic Chat lane (vscode-chat session) stays Chat.
  const classic = { sessions: [{ source: 'vscode-chat', id: 'c1' }, { source: 'copilot@vscode', id: 'a1' }], lanes: { chat: { streak: 1, sessionId: 'c1' } }, log: [] }
  assert.ok(splitAgentLane(classic).lanes.chat)
  assert.equal(splitAgentLane({ log: [] }).log.length, 0)
})

test('end to end: an agent-window session moves to the Agent lane and a 3 h silence in a turn is logged as a pause', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-agent-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TERM_PROGRAM', 'WT_SESSION', 'TERM_SESSION_ID', 'COPILOT_WORKSPACE_PATH', 'COPILOT_WORKSPACE_NAME', 'COPILOT_AGENT_PROMPT', 'GITHUB_COPILOT_API_TOKEN', 'VSCODE_GIT_IPC_HANDLE'].includes(k)))
  Object.assign(env, { EFFORT_GUARD_DIR: dir, COPILOT_CLI: '1', COPILOT_HOME: dir, EFFORT_GUARD_DEBUG: '' })
  const threeHoursAgo = new Date(Date.now() - 3 * 3600_000).toISOString()
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    turn: { struggled: false, reason: null, command: null }, streak: 0, calm: 1, log: [{ ts: threeHoursAgo, struggled: false, streak: 0, kind: 'chat', session: 'sessabc1' }],
    sessions: [{ source: 'copilot@vscode', id: 'sessabc1', last: threeHoursAgo }],
    lanes: { chat: { turn: { struggled: false, reason: null, command: null }, streak: 0, calm: 1, started: true, sessionId: 'sessabc1', last: threeHoursAgo } },
  }))
  const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
  call({ sessionId: 'sessabc1', toolName: 'edit', toolArgs: { path: 'a.ts' }, toolResult: { resultType: 'success' } }, 'tool')
  call({ sessionId: 'sessabc1', timestamp: Date.now(), prompt: 'next' }, 'prompt')
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state.lanes.chat, undefined)
  assert.ok(state.lanes.agent)
  assert.equal(state.log[0].kind, 'agent')
  const last = state.log.at(-1)
  assert.equal(last.kind, 'agent')
  assert.ok(last.pause >= 179 && last.pause <= 181, `pause ${last.pause}`)
})

// --- Field check of 2026-12-03 (points A–F) -------------------------------------------
import { agentFromEnv, planFromEnv } from '../src/effort-guard.mjs'
import { isMissingRead, REEDIT_IGNORE } from '../src/benign.mjs'

test('A: the agent and the plan come from CHAIN_AGENT / CHAIN_PLAN when the payload has none', () => {
  assert.equal(agentFromEnv({ CHAIN_AGENT: 'cli-implementation' }), 'cli-implementation')
  assert.equal(agentFromEnv({ CHAIN_AGENT: '57dba62b-87ca-478b-a7e5-1453f7669f49' }), null, 'an id is never an agent')
  assert.equal(agentFromEnv({ EFFORT_GUARD_AGENT: 'planner', CHAIN_AGENT: 'x' }), 'planner')
  assert.equal(agentFromEnv({}), null)
  assert.equal(planFromEnv({ CHAIN_PLAN: 'C:\\repo\\.github\\current-plan.md' }), 'current-plan.md')
  assert.equal(planFromEnv({}), null)
  const env = { CHAIN_AGENT: 'cli-regression-validator', CHAIN_PLAN: 'current-plan.md' }
  let s = { ...emptyState(), started: true }
  s = runHook('prompt', { prompt: 'valida' }, s, 3, new Date(), 8, 'cli', { session: { id: 'e25069f3', source: 'cli' }, env }).state
  s = runHook('prompt', { prompt: 'next' }, s, 3, new Date(), 8, 'cli', { session: { id: '22c27cba', source: 'cli' }, env: {} }).state
  assert.deepEqual([s.log.at(-1).session, s.log.at(-1).agent, s.log.at(-1).plan], ['e25069f3', 'cli-regression-validator', 'current-plan.md'])
  // The payload's own name wins over the environment.
  const own = runHook('prompt', { prompt: 'x', agentName: 'reviewer' }, { ...emptyState(), started: true }, 3, new Date(), 8, 'cli', { session: { id: 'a', source: 'cli' }, env }).state
  assert.equal(own.turn.agent, 'reviewer')
})

test('A: events.log says whether CHAIN_AGENT reached the hook, and doctor still parses the line', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-chain-'))
  const env = { ...process.env, COPILOT_HOME: home, EFFORT_GUARD_DIR: join(home, 'st'), CHAIN_AGENT: 'cli-implementation', CHAIN_PLAN: 'current-plan.md', EFFORT_GUARD_DEBUG: '' }
  execFileSync('node', ['src/effort-guard.mjs', 'prompt'], { input: JSON.stringify({ sessionId: 's1', prompt: 'go' }), env, encoding: 'utf8' })
  const line = readFileSync(join(home, 'st', 'events.log'), 'utf8').trim().split('\n').at(-1)
  assert.match(line, / agent=cli-implementation chainEnv=yes chainFile=no cwd=/)
  const parsed = parseEventLine(line)
  assert.equal(parsed.agent, 'cli-implementation')
  assert.equal(parsed.chainEnv, 'yes')
  assert.ok(parsed.cwd)
  assert.equal(parseEventLine('2026-11-02T10:00:00Z tool tool=bash struggled=false streak=0 session=x src=cli cwd=/r').cwd, '/r', 'old lines still parse')
  assert.ok(hostEnv({ CHAIN_AGENT: 'x' }).includes('CHAIN_AGENT'))
})

test('B: queue bookkeeping files are not re-edits; a code file edited again after a red test is', () => {
  assert.deepEqual(REEDIT_IGNORE, ['.github/pending-tasks/'])
  const edit = path => ({ toolName: 'edit', toolArgs: { path }, toolResult: { resultType: 'success' } })
  const cmd = 'mvn test "-Dtest=RecyclesRepositoryUnitTest,RecyclesHandlerTest" -q 2>&1 | Select-String -Pattern "Tests run:|FAIL|ERROR|BUILD"; "mvn exit=$LASTEXITCODE"'
  const red = { toolName: 'powershell', toolArgs: { command: cmd }, toolResult: { resultType: 'success', textResultForLlm: '[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0\n[ERROR] BUILD FAILURE\nmvn exit=1\n<exited with exit code 0>' } }
  const green = { toolName: 'powershell', toolArgs: { command: cmd }, toolResult: { resultType: 'success', textResultForLlm: '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\nmvn exit=0\n<exited with exit code 0>' } }
  const prompt = (state, id, text) => runHook('prompt', { prompt: text }, state, 3, new Date(), 8, 'cli', { session: { id, source: 'cli' } }).state
  const tool = (state, p) => runHook('tool', p, state, 3).state
  let s = { ...emptyState(), started: true }
  s = prompt(s, 'impl0001', 'implementa')
  s = tool(s, edit('C:\\repo\\.github\\pending-tasks\\task-1.md'))
  s = tool(s, edit('src/test/java/RecyclesRepositoryUnitTest.java'))
  s = tool(s, red)
  s = tool(s, edit('src/test/java/RecyclesRepositoryUnitTest.java'))
  s = tool(s, edit('C:\\repo\\.github\\pending-tasks\\task-1.md'))
  s = tool(s, green)
  s = prompt(s, 'impl0001', 'aggiorna il registro')
  s = tool(s, edit('.github/pending-tasks/task-1.md'))
  s = prompt(s, 'next0001', 'go')
  const [impl, log] = s.log.slice(-2)
  assert.equal(impl.reedits, undefined, 'the test file fixed after the red run ended green: not rework')
  assert.equal(impl.rework, undefined)
  assert.equal(impl.tests, 'green', 'D: last result of the turn, read from the text')
  assert.equal(impl.struggled, false, 'D: red then green is not struggling')
  assert.equal(log.reedits, undefined, 'the task file again is bookkeeping')
})

test('E: a view/search of a path that does not exist is counted apart, not as struggle', () => {
  assert.equal(isMissingRead('view', 'Path does not exist: C:\\repo\\facts.md'), true)
  assert.equal(isMissingRead('edit', 'Path does not exist'), false, 'only read-only tools')
  const miss = { toolName: 'view', toolArgs: { path: 'facts.md' }, toolResult: { resultType: 'failure', textResultForLlm: 'Path does not exist' } }
  let s = onTool(emptyState(), miss)
  s = onTool(s, { ...miss, toolName: 'glob' })
  assert.equal(s.turn.struggled, false)
  assert.equal(s.turn.missingReads, 2)
  const closed = closeTurn({ ...s, started: true }, 3)
  assert.equal(closed.state.log.at(-1).missingReads, 2)
  assert.equal(closed.state.log.at(-1).struggled, false)
  // A real failure still counts.
  assert.equal(onTool(emptyState(), { toolName: 'view', toolArgs: {}, toolResult: { resultType: 'failure', textResultForLlm: 'internal error' } }).turn.struggled, true)
})

// --- Field check of 2026-12-03 afternoon (points A–F, second round) --------------------
import { chainFromFile } from '../src/effort-guard.mjs'
import { testVerdict, printsTestRun, stillRunning, isTestCommand as isTestCmd } from '../src/detect.mjs'
import { isDenied } from '../src/benign.mjs'
import { utimesSync } from 'node:fs'

const edit2 = path => ({ toolName: 'edit', toolArgs: { path }, toolResult: { resultType: 'success' } })
const prompt2 = (state, id, text, opts = {}) => runHook('prompt', { prompt: text }, state, 3, new Date(), 8, 'cli', { session: { id, source: 'cli' }, env: {}, ...opts }).state
const tool2 = (state, p, opts = {}) => runHook('tool', p, state, 3, new Date(), 8, 'cli', { env: {}, ...opts }).state
const fail2 = (state, p) => runHook('failure', p, state, 3, new Date(), 8, 'cli', { env: {} }).state

test('A2: the agent and plan come from chain-logs/sessione-corrente.json when the variables do not arrive', () => {
  const base = mkdtempSync(join(tmpdir(), 'eg-chainfile-'))
  const main = join(base, 'register-temporary-layer')
  const worktree = join(base, 'register-temporary-layer-agent')
  mkdirSync(join(main, 'chain-logs'), { recursive: true })
  mkdirSync(join(worktree, 'src'), { recursive: true })
  const file = join(main, 'chain-logs', 'sessione-corrente.json')
  writeFileSync(file, '\uFEFF' + JSON.stringify({ CHAIN_AGENT: 'cli-implementation', CHAIN_PLAN: 'C:\\repo\\.github\\current-plan.md' }))
  // Found from the queue worktree (sibling `<project>-agent`) and from a subfolder.
  assert.deepEqual(chainFromFile(join(worktree, 'src')), { agent: 'cli-implementation', plan: 'current-plan.md', file })
  // A stale file (older than 12 h, no session) labels nothing.
  const old = new Date(Date.now() - 13 * 3600_000)
  utimesSync(file, old, old)
  assert.equal(chainFromFile(worktree), null)
  // With a session it applies to that session only, however old.
  writeFileSync(file, JSON.stringify({ agent: 'reviewer', session: '0e79b8f7-1111-2222-3333-25571a04aaaa' }))
  utimesSync(file, old, old)
  assert.equal(chainFromFile(worktree, { session: '25571a04aaaa' })?.agent, 'reviewer')
  assert.equal(chainFromFile(worktree, { session: 'db85a456' }), null)
  assert.equal(chainFromFile(join(base, 'nowhere')), null)
  // The hook end to end: no CHAIN_AGENT in the environment, the file names the agent.
  writeFileSync(file, JSON.stringify({ agent: 'cli-regression-validator', plan: 'current-plan.md' }))
  const home = mkdtempSync(join(tmpdir(), 'eg-chainfile-home-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CHAIN_AGENT', 'CHAIN_PLAN', 'EFFORT_GUARD_AGENT', 'EFFORT_GUARD_PLAN'].includes(k)))
  Object.assign(env, { COPILOT_HOME: home, EFFORT_GUARD_DIR: join(home, 'st'), EFFORT_GUARD_DEBUG: '' })
  const call = p => execFileSync('node', [join(process.cwd(), 'src/effort-guard.mjs'), 'prompt'], { input: JSON.stringify(p), env, encoding: 'utf8' })
  call({ sessionId: 'db85a456', prompt: 'valida', cwd: worktree })
  call({ sessionId: 'next0001', prompt: 'go', cwd: worktree })
  const state = JSON.parse(readFileSync(join(home, 'st', 'state.json'), 'utf8'))
  assert.equal(state.log.at(-1).agent, 'cli-regression-validator')
  assert.equal(state.log.at(-1).plan, 'current-plan.md')
  assert.match(readFileSync(join(home, 'st', 'events.log'), 'utf8'), / agent=cli-regression-validator chainEnv=no chainFile=yes cwd=/)
})

test('B2/B3: rework comes from files and results, never from the prompt text', () => {
  const red = { toolName: 'powershell', toolArgs: { command: 'mvn test' }, toolResult: { resultType: 'success', textResultForLlm: '[ERROR] Tests run: 3, Failures: 1\n[ERROR] BUILD FAILURE' } }
  const fail = { toolName: 'powershell', toolArgs: { command: 'node build.mjs' }, toolResult: { resultType: 'success', textResultForLlm: 'boom\n<exited with exit code 2>' } }
  // 17ee29d3: planner triage, no file written, then a prompt full of rework words.
  let s = { ...emptyState(), started: true }
  s = prompt2(s, '17ee29d3', 'fai il triage del piano')
  s = tool2(s, { toolName: 'view', toolArgs: { path: 'plan.md' }, toolResult: { resultType: 'success', textResultForLlm: 'x' } })
  s = tool2(s, { toolName: 'update_todo', toolArgs: { todos: '- [x] a' }, toolResult: { resultType: 'success', textResultForLlm: 'ok' } })
  s = prompt2(s, '17ee29d3', 'non funziona, correggi e rifai il piano')
  s = prompt2(s, 'next0001', 'go')
  assert.equal(s.log.some(e => e.rework), false)
  // Same file written again inside the turn after a failed command: rework of this turn.
  let t = { ...emptyState(), started: true }
  t = prompt2(t, 'impl0001', 'implementa')
  t = tool2(t, edit2('src/A.java'))
  t = tool2(t, fail)
  t = tool2(t, edit2('src/A.java'))
  t = prompt2(t, 'next0001', 'go')
  assert.deepEqual([t.log.at(-1).rework, t.log.at(-1).reedits], [true, 1])
  // A different file after the error is not rework.
  let u = { ...emptyState(), started: true }
  u = prompt2(u, 'impl0002', 'implementa')
  u = tool2(u, edit2('src/A.java'))
  u = tool2(u, red)
  u = tool2(u, edit2('src/B.java'))
  u = prompt2(u, 'next0002', 'go')
  assert.equal(u.log.at(-1).rework, undefined)
  // Across turns: the next turn of the same session writes again a file of the red turn.
  let v = { ...emptyState(), started: true }
  v = prompt2(v, 'solo0001', 'aggiungi il mapper')
  v = tool2(v, edit2('src/A.java'))
  v = tool2(v, red)
  v = prompt2(v, 'solo0001', 'continua')
  v = tool2(v, edit2('src/A.java'))
  const r = runHook('prompt', { prompt: 'ok' }, v, 3, new Date(), 8, 'cli', { session: { id: 'solo0001', source: 'cli' }, env: {} })
  const [first, second] = r.state.log.slice(-2)
  assert.deepEqual([first.rework, second.rework, second.reedits], [true, undefined, 1])
  assert.equal(r.reworkOf.session, 'solo0001')
  // Another session writing the same file is not rework of it.
  let w = { ...emptyState(), started: true }
  w = prompt2(w, 'impl0003', 'implementa')
  w = tool2(w, edit2('src/A.java'))
  w = tool2(w, red)
  w = prompt2(w, 'fix00003', 'sistema')
  w = tool2(w, edit2('src/A.java'))
  w = prompt2(w, 'next0003', 'go')
  assert.equal(w.log.some(e => e.rework), false)
})

test('C2: files outside the project (Copilot session files) and shell input are not edits; old session-less entries are not compared', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'eg-files-'))
  assert.equal(isEditTool('write_powershell'), false)
  assert.equal(isEditTool('write_bash'), false)
  assert.equal(isEditTool('create'), true)
  const outside = 'C:\\Users\\me\\.copilot\\session-state\\db85a456\\plan.md'
  assert.deepEqual(editedFiles({ path: outside }, [], 'C:\\repo'), [])
  assert.deepEqual(editedFiles({ path: '/tmp/x.txt' }, [], '/repo'), [])
  assert.equal(editedFiles({ path: 'C:\\repo\\src\\A.java' }, [], 'C:\\repo')[0], editedFiles({ path: 'src/A.java' }, [], 'C:\\repo')[0])
  assert.deepEqual(editedFiles({ path: '.copilot/plan.md' }), [])
  // The validator writes only its plan in the session folder, twice: no file, no re-edit.
  let s = { ...emptyState(), started: true, recentFiles: [editedFiles({ path: 'src/A.java' })] }
  s = prompt2(s, 'db85a456', 'valida')
  s = tool2(s, edit2(join(homedir(), '.copilot', 'session-state', 'db85a456', 'plan.md')), { cwd })
  s = tool2(s, { toolName: 'write_powershell', toolArgs: { shellId: '3', input: 'y' }, toolResult: { resultType: 'success', textResultForLlm: '' } }, { cwd })
  s = prompt2(s, 'db85a456', 'continua')
  s = tool2(s, edit2(join(homedir(), '.copilot', 'session-state', 'db85a456', 'plan.md')), { cwd })
  s = tool2(s, edit2('src/A.java'), { cwd })
  s = prompt2(s, 'next0001', 'go')
  const [first, second] = s.log.slice(-2)
  assert.equal(first.files, undefined)
  assert.equal(first.reedits, undefined)
  assert.equal(second.files, 1)
  assert.equal(second.reedits, undefined, 'src/A.java was in a session-less entry of before: not comparable')
})

test('D2: the test result is read from the text, also through read_powershell and Windows spellings', () => {
  assert.equal(testVerdict('[ERROR] Tests run: 3, Failures: 3, Errors: 0, Skipped: 0\n[ERROR] BUILD FAILURE'), 'red')
  assert.equal(testVerdict('[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS'), 'green')
  assert.equal(testVerdict('Tests run: 3, Failures: 0, Errors: 1'), 'red')
  assert.equal(testVerdict('BUILD SUCCESSFUL in 4s'), 'green')
  assert.equal(testVerdict('nothing here'), null)
  for (const c of ['.\\mvnw.cmd test', 'C:\\tools\\maven\\bin\\mvn.cmd -q test', 'cmd /c "mvn test"', '& "mvn" test -Dtest=X']) assert.equal(isTestCmd(c), true, c)
  assert.equal(printsTestRun('.\\scripts\\run-tests.ps1', '[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS'), true)
  assert.equal(printsTestRun('Get-Content target\\build.log', 'Tests run: 3, Failures: 1\nBUILD FAILURE'), false)
  assert.equal(stillRunning('Command still running after 30 seconds. Use read_powershell with shellId 7'), true)

  // 0e79b8f7: mvn test | Select-String, red with exit 1, then green; the long run's
  // output arrives through read_powershell.
  const cmd = 'mvn test -Dtest=DistStopPidTest -q 2>&1 | Select-String -Pattern "Tests run|BUILD"'
  const ps = (text, args = {}) => ({ toolName: 'powershell', toolArgs: { command: cmd, ...args }, toolResult: { resultType: 'success', textResultForLlm: text } })
  const read = text => ({ toolName: 'read_powershell', toolArgs: { shellId: '7' }, toolResult: { resultType: 'success', textResultForLlm: text } })
  let s = { ...emptyState(), started: true }
  s = prompt2(s, '0e79b8f7', 'fix DistStopPid')
  s = tool2(s, ps('Command still running after 30 seconds. Use read_powershell with shellId: 7'))
  assert.equal(s.turn.tests, undefined, 'no verdict while it runs')
  s = tool2(s, read('[ERROR] Tests run: 3, Failures: 3, Errors: 0, Skipped: 0\n[ERROR] BUILD FAILURE\n<exited with exit code 1>'))
  assert.equal(s.turn.tests, 'red')
  assert.equal(s.turn.struggled, true)
  s = tool2(s, edit2('src/DistStopPid.java'))
  s = tool2(s, ps('[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n<exited with exit code 1>'))
  assert.equal(s.turn.tests, 'green', 'the text says green even if the pipe reports 1')
  s = prompt2(s, 'next0001', 'go')
  const row = s.log.at(-1)
  assert.deepEqual([row.session, row.tests, row.struggled], ['0e79b8f7', 'green', false])
})

test('E2: a refused tool is counted as denied; a failed exit that ends the turn is not struggling', () => {
  assert.equal(isDenied('denied', ''), true)
  assert.equal(isDenied('failure', 'Permission denied and could not request permission from user', true), true)
  assert.equal(isDenied('failure', 'Permission denied: shell(Remove-Item) is denied by the configured rules', true), true)
  assert.equal(isDenied('success', 'bash: ./run.sh: Permission denied', false), false, "a command's own EACCES is not a rule")
  // 62b5ce2a: the validator is refused Remove-Item.
  let s = { ...emptyState(), started: true }
  s = prompt2(s, '62b5ce2a', 'valida')
  s = fail2(s, { toolName: 'powershell', toolArgs: { command: 'Remove-Item tmp -Recurse' }, error: { message: 'Permission denied and could not request permission from user: shell(Remove-Item)' } })
  assert.equal(s.turn.struggled, false)
  s = prompt2(s, 'next0001', 'go')
  assert.equal(s.log.at(-1).denied, 1)
  assert.equal(s.log.at(-1).struggled, false)

  // A checker that is not a flow-control script (those: test "B 9/12") exits 1 on a finding, then the session answers.
  const check = { toolName: 'powershell', toolArgs: { command: 'node tools/check-coverage.mjs --strict' }, toolResult: { resultType: 'success', textResultForLlm: 'R1: step 3 has no test\n<exited with exit code 1>' } }
  let r = { ...emptyState(), started: true }
  r = prompt2(r, 'rev00001', 'rivedi il piano')
  r = tool2(r, check)
  assert.equal(r.turn.struggled, true, 'provisional while the turn is open')
  r = tool2(r, { toolName: 'view', toolArgs: { path: 'plan.md' }, toolResult: { resultType: 'success', textResultForLlm: '...' } })
  r = prompt2(r, 'next0001', 'go')
  assert.deepEqual([r.log.at(-1).struggled, r.log.at(-1).cleared, r.streak], [false, 'final_exit', 0])

  // The same exit followed by another attempt is still struggling.
  let t = { ...emptyState(), started: true }
  t = prompt2(t, 'rev00002', 'rivedi')
  t = tool2(t, check)
  t = tool2(t, edit2('plan.md'))
  t = tool2(t, { ...check, toolArgs: { command: 'node tools/check-coverage.mjs' } })
  t = prompt2(t, 'next0002', 'go')
  assert.equal(t.log.at(-1).struggled, true)
  // An earlier struggle in the turn is kept when the final exit is forgiven.
  let u = { ...emptyState(), started: true }
  u = prompt2(u, 'rev00003', 'rivedi')
  u = fail2(u, { toolName: 'edit', toolArgs: { path: 'a' }, error: 'boom' })
  u = tool2(u, check)
  u = prompt2(u, 'next0003', 'go')
  assert.deepEqual([u.log.at(-1).struggled, u.log.at(-1).reason], [true, 'tool_error'])
})

test('F2: one closed turn is one log row (and one CSV row); the open turn is not counted yet', () => {
  let s = { ...emptyState(), started: true }
  for (let i = 0; i < 9; i++) s = runHook('prompt', { prompt: `p${i}` }, s, 3, new Date(), 8, 'agent', { session: { id: '1c14d672', source: 'copilot@vscode' }, env: {} }).state
  assert.equal(s.log.filter(e => e.kind === 'agent' && e.session === '1c14d672').length, 8, '9 prompts: 8 closed turns, the 9th is still open')
})

// --- Field check of 2026-12-04 (points B, D2, G, H, I) ---------------------------------
test('D2b: planner scripts that only quote the runners in their output are not test runs', () => {
  const plan = 'Step 4: verify\n- Atteso: `[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0` e BUILD SUCCESS\nanchors ok: 12/12\n<exited with exit code 0>'
  for (const command of ['node .github/scripts/validate-plan.mjs --strict', 'node C:\\repo\\.github\\scripts\\verify-plan-anchors.mjs']) {
    assert.equal(isTestCmd(command), false, command)
    assert.equal(printsTestRun(command, plan), false, command)
    let s = { ...emptyState(), started: true }
    s = prompt2(s, 'e9aa7947', 'controlla il piano')
    s = tool2(s, { toolName: 'powershell', toolArgs: { command }, toolResult: { resultType: 'success', textResultForLlm: plan } })
    s = prompt2(s, 'next0001', 'go')
    assert.equal(s.log.at(-1).tests, undefined, command)
  }
  // Real Maven output through a script still counts, and says how it was recognised.
  const out = '[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n[INFO] \n[INFO] BUILD SUCCESS\n'
  let s = onTool(emptyState(), { toolName: 'powershell', toolArgs: { command: '.\\scripts\\verify.ps1' }, toolResult: { resultType: 'success', textResultForLlm: out } })
  assert.deepEqual([s.turn.tests, s.turn.testsVia], ['green', 'output'])
  s = onTool(emptyState(), { toolName: 'powershell', toolArgs: { command: 'mvn test' }, toolResult: { resultType: 'success', textResultForLlm: out } })
  assert.equal(s.turn.testsVia, 'command')
})

test('G: the gap mark goes on the turn after the pause, with its session; tool events name a turn with no prompt; a reset keeps the session', () => {
  const now = new Date('2026-12-04T09:19:15Z')
  let s = { ...emptyState(), started: true }
  s = runHook('prompt', { prompt: 'ieri' }, s, 3, new Date('2026-12-03T17:00:00Z'), 8, 'agent', { session: { id: '1c14d672', source: 'copilot@vscode' }, env: {} }).state
  const paused = newEpisode(s, { last: '2026-12-03T17:05:00Z', now, gapMinutes: 30, sessionId: '17ee29d3' })
  s = runHook('prompt', { prompt: 'oggi' }, paused, 3, now, 8, 'agent', { session: { id: '17ee29d3', source: 'copilot@vscode' }, env: {} }).state
  s = runHook('prompt', { prompt: 'poi' }, s, 3, now, 8, 'agent', { session: { id: '17ee29d3', source: 'copilot@vscode' }, env: {} }).state
  const [before, after] = s.log.slice(-2)
  assert.deepEqual([before.session, before.episode], ['1c14d672', undefined])
  assert.deepEqual([after.session, after.episode], ['17ee29d3', 'gap'])
  // A turn that got no prompt (reset in between) takes the session of its first tool event.
  let t = resetState({ ...emptyState(), started: true })
  t = runHook('tool', edit2('src/A.java'), t, 3, now, 8, 'cli', { session: { id: '20584446', source: 'cli' }, env: {} }).state
  t = prompt2(t, 'next0001', 'go')
  assert.equal(t.log.at(-1).session, '20584446')
  // A reset keeps the open turn's session; with no event after it, it logs no empty row.
  let u = { ...emptyState(), started: true }
  u = prompt2(u, 'abc12345', 'lavora')
  u = resetState(u)
  assert.equal(u.turn.session, 'abc12345')
  const empty = closeTurn({ ...resetState({ ...emptyState(), started: true, log: [{ ts: 'x' }] }) }, 3)
  assert.equal(empty.logged, undefined)
  assert.equal(empty.state.log.length, 1)
})

test('H: sessionEnd closes the ending session\'s turn at once; the next prompt does not log it twice', () => {
  let s = { ...emptyState(), started: true }
  s = prompt2(s, '24cd9c78', 'valida', { env: { CHAIN_AGENT: 'cli-regression-validator' } })
  s = prompt2(s, '84af6645', 'aggiorna il contesto', { env: { CHAIN_AGENT: 'cli-context-updater' } })
  s = tool2(s, edit2('docs/context.md'))
  // Another session ending does not close this turn.
  assert.equal(runHook('end', {}, s, 3, new Date(), 8, 'cli', { session: { id: 'other001', source: 'cli' }, env: {} }).state.log.length, s.log.length)
  const end = runHook('end', { reason: 'complete' }, s, 3, new Date(), 8, 'cli', { session: { id: '84af6645', source: 'cli' }, env: {} })
  assert.equal(end.closedAtEnd, true)
  const row = end.state.log.at(-1)
  assert.deepEqual([row.session, row.agent, row.kind, row.files], ['84af6645', 'cli-context-updater', 'cli', 1])
  // A second sessionEnd, then the next queue's first prompt: no extra row.
  const again = runHook('end', {}, end.state, 3, new Date(), 8, 'cli', { session: { id: '84af6645', source: 'cli' }, env: {} }).state
  assert.equal(again.log.length, end.state.log.length)
  const next = prompt2(again, 'aaaa1111', 'nuova coda')
  assert.equal(next.log.length, end.state.log.length)
  assert.equal(next.turn.session, 'aaaa1111')
  // End to end: the user install registers sessionEnd, and the hook writes the row.
  const home = mkdtempSync(join(tmpdir(), 'eg-end-'))
  execFileSync('node', ['scripts/install.mjs', '--user'], { env: { ...process.env, COPILOT_HOME: home }, encoding: 'utf8' })
  const cfg = JSON.parse(readFileSync(join(home, 'hooks', 'effort-guard.json'), 'utf8'))
  assert.ok(cfg.hooks.sessionEnd, 'sessionEnd registered')
  assert.ok(cfg.hooks.agentStop, 'agentStop registered: it closes the turn when the agent finishes answering')
  const env = { ...process.env, COPILOT_HOME: home, EFFORT_GUARD_DIR: join(home, 'st'), EFFORT_GUARD_DEBUG: '', COPILOT_AGENT_PROMPT: '', GITHUB_COPILOT_API_TOKEN: '' }
  const call = (p, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(p), env, encoding: 'utf8' })
  call({ sessionId: 'prev0001', prompt: 'x' }, 'prompt')
  call({ sessionId: '84af6645', prompt: 'aggiorna' }, 'prompt')
  call({ sessionId: '84af6645', toolName: 'view', toolArgs: { path: 'a' }, toolResult: { resultType: 'success', textResultForLlm: 'ok' } }, 'tool')
  call({ sessionId: '84af6645', reason: 'complete' }, 'end')
  const state = JSON.parse(readFileSync(join(home, 'st', 'state.json'), 'utf8'))
  assert.equal(state.log.at(-1).session, '84af6645')
})

// --- Field check of 2026-12-04 (CSV of 4/12: late rows, probe reads) -------------------

// Payloads as Copilot CLI sends them (sessionId, timestamp, cwd, toolName, toolArgs,
// toolResult.resultType / textResultForLlm; errorOccurred has error + errorContext).
const WT = 'C:\\work\\register-temporary-layer-agent'
const at = hhmm => new Date(`2026-12-04T${hhmm}Z`)
const hook = (event, payload, state, time, id, lane = 'cli', env = {}) =>
  runHook(event, { sessionId: id, timestamp: time.getTime(), cwd: WT, ...payload }, state, 3, time, 8, lane, { session: { id, source: 'cli' }, env }).state

test('A 4/12: a turn\'s row is written when it ends (agentStop), with its time, session and agent', () => {
  let s = { ...emptyState(), started: true }
  // cli-context-updater (session 42784d11) works 16:02–16:08, then the agent stops.
  s = hook('prompt', { prompt: 'aggiorna il contesto' }, s, at('16:02:00'), '42784d11', 'cli', { CHAIN_AGENT: 'cli-context-updater' })
  s = hook('tool', { toolName: 'edit', toolArgs: { path: `${WT}\\docs\\context.md` }, toolResult: { resultType: 'success', textResultForLlm: 'File updated' } }, s, at('16:08:00'), '42784d11')
  const rows = s.log.length
  // agentStop of another session does not close this turn.
  assert.equal(hook('stop', {}, s, at('16:08:10'), '42d3cb0c').log.length, rows)
  s = hook('stop', {}, s, at('16:08:30'), '42784d11')
  assert.equal(s.log.length, rows + 1, 'row written at agentStop, not at the next prompt')
  const row = s.log.at(-1)
  assert.deepEqual([row.ts, row.session, row.agent, row.kind], ['2026-12-04T16:08:30.000Z', '42784d11', 'cli-context-updater', 'cli'])
  // A late event that changes nothing does not reopen the closed turn as a row of its own.
  s = hook('failure', { error: { message: 'rate limited', name: 'Error' }, errorContext: 'model_call' }, s, at('16:09:00'), '42784d11')
  // cli-implementation (42d3cb0c) starts at 16:17: no row of 42784d11 with 16:17 any more.
  s = hook('prompt', { prompt: 'implementa' }, s, at('16:17:08'), '42d3cb0c', 'cli', { CHAIN_AGENT: 'cli-implementation' })
  assert.equal(s.log.length, rows + 1)
  assert.equal(s.log.filter(e => e.session === '42784d11').length, 1)
  assert.equal(s.turn.session, '42d3cb0c')
  // A duplicate agentStop (hooks registered twice) logs nothing more.
  s = hook('stop', {}, s, at('16:50:00'), '42d3cb0c')
  assert.equal(s.log.at(-1).ts, '2026-12-04T16:50:00.000Z')
  assert.equal(hook('stop', {}, s, at('16:50:01'), '42d3cb0c').log.length, s.log.length)
})

test('A 4/12: with no end event the row keeps the time of the turn\'s last event, not the flush time', () => {
  let s = { ...emptyState(), started: true }
  // The real updater (…4014ffbd96e) 16:55–17:02; hooks without agentStop/sessionEnd.
  s = hook('prompt', { prompt: 'aggiorna il contesto' }, s, at('16:55:00'), 'a1b2-4014ffbd96e', 'cli', { CHAIN_AGENT: 'cli-context-updater' })
  s = hook('tool', { toolName: 'view', toolArgs: { path: `${WT}\\docs\\context.md` }, toolResult: { resultType: 'success', textResultForLlm: '1. # Context' } }, s, at('16:58:00'), 'a1b2-4014ffbd96e')
  s = hook('tool', { toolName: 'edit', toolArgs: { path: `${WT}\\docs\\context.md` }, toolResult: { resultType: 'success', textResultForLlm: 'File updated' } }, s, at('17:02:00'), 'a1b2-4014ffbd96e')
  // Next prompt in this folder hours later, after a pause: the new turn is the gap one.
  const later = at('19:40:00')
  const view = newEpisode(s, { last: '2026-12-04T17:02:00.000Z', now: later, sessionId: 'ffff0001' })
  s = runHook('prompt', { prompt: 'nuova coda' }, view, 3, later, 8, 'cli', { session: { id: 'ffff0001', source: 'cli' }, env: {} }).state
  const row = s.log.at(-1)
  assert.deepEqual([row.ts, row.session, row.agent, row.episode], ['2026-12-04T17:02:00.000Z', 'a1b2-4014ffbd96e', 'cli-context-updater', undefined])
  assert.equal(s.turn.episode, 'gap', 'the gap belongs to the turn after the pause')
  // Checkout principale: Agent session 17ee29d3 ends 10:00, its sessionEnd only arrives at
  // 15:27 (window closed): the row says 10:00.
  let a = { ...emptyState(), started: true }
  a = hook('prompt', { prompt: 'pianifica' }, a, at('09:55:00'), '17ee29d3', 'agent')
  a = hook('tool', { toolName: 'create', toolArgs: { path: 'C:\\work\\register-temporary-layer\\plan.md' }, toolResult: { resultType: 'success', textResultForLlm: 'Created file' } }, a, at('10:00:00'), '17ee29d3', 'agent')
  a = hook('end', { reason: 'complete' }, a, at('15:27:00'), '17ee29d3', 'agent')
  assert.deepEqual([a.log.at(-1).ts, a.log.at(-1).session, a.log.at(-1).kind], ['2026-12-04T10:00:00.000Z', '17ee29d3', 'agent'])
})

test('A 4/12 end to end: the user install registers agentStop and the hook writes the row at once', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-stop-'))
  execFileSync('node', ['scripts/install.mjs', '--user'], { env: { ...process.env, COPILOT_HOME: home }, encoding: 'utf8' })
  const cfg = JSON.parse(readFileSync(join(home, 'hooks', 'effort-guard.json'), 'utf8'))
  assert.ok(cfg.hooks.agentStop && cfg.hooks.sessionEnd)
  const env = { ...process.env, COPILOT_HOME: home, EFFORT_GUARD_DIR: join(home, 'st'), EFFORT_GUARD_DEBUG: '', COPILOT_AGENT_PROMPT: '', GITHUB_COPILOT_API_TOKEN: '', CHAIN_AGENT: 'cli-context-updater' }
  const call = (p, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(p), env, encoding: 'utf8' })
  call({ sessionId: 'prev0001', timestamp: Date.now(), prompt: 'x' }, 'prompt')
  call({ sessionId: '42784d11', timestamp: Date.now(), prompt: 'aggiorna' }, 'prompt')
  call({ sessionId: '42784d11', timestamp: Date.now(), toolName: 'edit', toolArgs: { path: 'docs/context.md' }, toolResult: { resultType: 'success', textResultForLlm: 'File updated' } }, 'tool')
  const before = JSON.parse(readFileSync(join(home, 'st', 'state.json'), 'utf8')).log.length
  assert.equal(call({ sessionId: '42784d11', timestamp: Date.now() }, 'stop'), '', 'nothing printed outside the cloud')
  const log = JSON.parse(readFileSync(join(home, 'st', 'state.json'), 'utf8')).log
  assert.equal(log.length, before + 1)
  assert.deepEqual([log.at(-1).session, log.at(-1).agent], ['42784d11', 'cli-context-updater'])
})

test('B 4/12: probe reads of missing paths (view, errorOccurred, rg os error 2) do not make the turn struggling', () => {
  const RT = 'C:\\work\\register-temporary-layer'
  let s = { ...emptyState(), started: true }
  s = hook('prompt', { prompt: 'implementa il task' }, s, at('15:40:00'), 'deee5739', 'agent')
  // view of an optional file: postToolUse with resultType failure…
  s = hook('tool', { toolName: 'view', toolArgs: { path: `${RT}\\.github\\pending-tasks\\facts.md` }, toolResult: { resultType: 'failure', textResultForLlm: `Path does not exist: ${RT}\\.github\\pending-tasks\\facts.md` } }, s, at('15:40:10'), 'deee5739', 'agent')
  // …and the same failure again from errorOccurred, which names no tool.
  s = hook('failure', { error: { message: `Path does not exist: ${RT}\\.github\\pending-tasks\\facts.md`, name: 'Error' }, errorContext: 'tool_execution', recoverable: true }, s, at('15:40:10'), 'deee5739', 'agent')
  // rg on a folder that is not there (Windows, English and Italian messages).
  s = hook('tool', { toolName: 'rg', toolArgs: { pattern: 'TemporaryLayer', path: `${RT}\\src\\legacy` }, toolResult: { resultType: 'failure', textResultForLlm: `rg: ${RT}\\src\\legacy: IO error for operation on ${RT}\\src\\legacy: The system cannot find the file specified. (os error 2)` } }, s, at('15:41:00'), 'deee5739', 'agent')
  s = hook('tool', { toolName: 'rg', toolArgs: { pattern: 'Layer', path: `${RT}\\old` }, toolResult: { resultType: 'failure', textResultForLlm: `rg: ${RT}\\old: IO error for operation on ${RT}\\old: Impossibile trovare il percorso specificato. (os error 3)` } }, s, at('15:41:05'), 'deee5739', 'agent')
  assert.equal(s.turn.struggled, false)
  assert.equal(s.turn.missingReads, 4)
  // The turn goes on normally.
  s = hook('tool', { toolName: 'edit', toolArgs: { path: `${RT}\\src\\main\\java\\Layer.java` }, toolResult: { resultType: 'success', textResultForLlm: 'File updated' } }, s, at('15:43:00'), 'deee5739', 'agent')
  s = hook('stop', {}, s, at('15:44:00'), 'deee5739', 'agent')
  const row = s.log.at(-1)
  assert.deepEqual([row.struggled, row.reason, row.missingReads, row.session], [false, null, 4, 'deee5739'])
  // Real errors still count: an rg pattern error, a tool-less crash.
  const t0 = { ...emptyState(), started: true }
  assert.equal(onTool(t0, { toolName: 'rg', toolArgs: { pattern: '(' }, toolResult: { resultType: 'failure', textResultForLlm: 'rg: regex parse error: unclosed group' } }).turn.struggled, true)
  assert.equal(onTool(t0, { error: { message: 'tool crashed', name: 'ToolError' }, errorContext: 'tool_execution' }, { failed: true }).turn.struggled, true)
  assert.equal(isMissingRead('powershell', 'Get-Content : Cannot find path'), false, 'a shell is judged by its exit code')
})

test('A 4/12: doctor says when the installed hooks miss agentStop / sessionEnd', async () => {
  const { endHooksMissing } = await import('../src/effort-guard.mjs')
  const { formatDoctor } = await import('../src/report.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'eg-doc-'))
  const file = join(dir, 'effort-guard.json')
  writeFileSync(file, '﻿' + JSON.stringify({ version: 1, hooks: { userPromptSubmitted: [], postToolUse: [], sessionEnd: [] } }))
  assert.deepEqual(endHooksMissing(file), ['agentStop'])
  assert.deepEqual(endHooksMissing(join(dir, 'none.json')), [])
  const out = formatDoctor({ nodeVersion: 'v22', hooksFile: file, hooksFound: true, missingEndHooks: ['agentStop'], stateDir: dir, stateExists: true, threshold: 3, debug: false, events: [], projects: [] })
  assert.match(out, /agentStop not registered: .*Update the hooks/)
})

// --- Field check of 2026-12-09 (CSV of 9/12, RTL: points A, B, C) --------------------

// The agent window (copilot@vscode): prompts and tools arrive in the CLI format, with
// COPILOT_HOME + COPILOT_CLI and no terminal; its stop arrives in the VS Code format
// (hookEventName Stop, stopReason, stop_hook_active, transcript path).
function agentWindowEnv(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TERM_PROGRAM', 'WT_SESSION', 'TERM_SESSION_ID', 'COPILOT_WORKSPACE_PATH', 'COPILOT_WORKSPACE_NAME', 'COPILOT_AGENT_PROMPT', 'GITHUB_COPILOT_API_TOKEN', 'VSCODE_GIT_IPC_HANDLE', 'ELECTRON_RUN_AS_NODE', 'VSCODE_CRASH_REPORTER_PROCESS_TYPE', 'CHAIN_AGENT', 'CHAIN_PLAN'].includes(k)))
  return Object.assign(env, { EFFORT_GUARD_DIR: dir, COPILOT_CLI: '1', COPILOT_HOME: dir, EFFORT_GUARD_DEBUG: '', EFFORT_GUARD_AGENT: 'implementation-planner' })
}

test('A 9/12: the VS Code stop of an agent-window session closes its turn in the Agent lane, at the stop time', () => {
  for (const stopShape of [
    sid => ({ hookEventName: 'Stop', sessionId: sid, timestamp: Date.now(), cwd: process.cwd(), stopReason: 'end_turn', stop_hook_active: false, transcriptPath: 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\workspaceStorage\\x\\transcript.jsonl' }),
    sid => ({ hook_event_name: 'Stop', session_id: sid, timestamp: new Date().toISOString(), cwd: process.cwd(), stop_hook_active: false, transcript_path: '/tmp/transcript.jsonl' }),
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'eg-stop9-'))
    const env = agentWindowEnv(dir)
    const call = (payload, arg) => execFileSync('node', ['src/effort-guard.mjs', arg], { input: JSON.stringify(payload), env, encoding: 'utf8' })
    const sid = 'b7c1-9e02-deee5739'
    call({ sessionId: 'prev0001', timestamp: Date.now(), prompt: 'x' }, 'prompt')
    call({ sessionId: sid, timestamp: Date.now(), prompt: 'rendi eseguibile plan-aml-1802-bis-legami.md' }, 'prompt')
    call({ sessionId: sid, timestamp: Date.now(), toolName: 'edit', toolArgs: { path: 'plan-aml-1802-bis-legami.md' }, toolResult: { resultType: 'success', textResultForLlm: 'File updated' } }, 'tool')
    const before = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    assert.ok(before.lanes.agent, 'prompts and tools are in the Agent lane')
    const rows = before.log.length
    const t0 = Date.now()
    // The hook file names it agentStop; VS Code sends its own event name in the payload.
    assert.equal(call(stopShape(sid), 'stop'), '')
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    assert.equal(state.log.length, rows + 1, 'row written at the stop, not at the next session')
    const row = state.log.at(-1)
    assert.deepEqual([row.kind, row.session, row.agent], ['agent', 'deee5739', 'implementation-planner'])
    assert.ok(Math.abs(Date.parse(row.ts) - t0) < 5000, `row at the stop time, got ${row.ts}`)
    assert.equal(state.lanes.chat, undefined, 'the stop did not open a Chat lane')
    assert.equal(state.lanes.agent.turn.ended, true)
    // The next session in the folder logs nothing more for deee5739.
    call({ sessionId: 'next0009', timestamp: Date.now(), prompt: 'altro piano' }, 'prompt')
    assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).log.filter(e => e.session === 'deee5739').length, 1)
  }
})

test('A 9/12: a turn left open by an older version is logged at its lane\'s last event, not at the flush', () => {
  // The planner's last turn of 4/12 (lane last event 15:45Z) is closed by the first prompt
  // of 9/12 09:40: it must say 4/12 15:45, not 9/12 09:40.
  const view = { turn: { struggled: false, reason: null, command: null, session: 'deee5739', files: ['plan.md'] }, streak: 0, calm: 2, started: true, log: [{ ts: '2026-12-04T15:00:00.000Z', struggled: false, streak: 0, kind: 'agent' }], last: '2026-12-04T15:45:12.000Z' }
  const now = new Date('2026-12-09T09:40:25Z')
  const s = runHook('prompt', { prompt: 'nuova chat' }, newEpisode(view, { last: view.last, now, sessionId: 'a0b1c2d3' }), 3, now, 8, 'agent', { session: { id: 'a0b1c2d3', source: 'copilot@vscode' }, env: {} }).state
  assert.deepEqual([s.log.at(-1).ts, s.log.at(-1).session, s.log.at(-1).kind], ['2026-12-04T15:45:12.000Z', 'deee5739', 'agent'])
  // The turn's own last event still wins when it has one.
  const own = closeTurn({ ...view, turn: { ...view.turn, lastAt: '2026-12-04T15:44:00.000Z' } }, 3, now)
  assert.equal(own.state.log.at(-1).ts, '2026-12-04T15:44:00.000Z')
})

test('B 9/12: exit 1 of the plan flow-control scripts is a verdict, not a struggle, until the same command fails 3 times in the session', async () => {
  const { isCheckScript } = await import('../src/benign.mjs')
  for (const c of ['node .github/scripts/validate-plan.mjs --strict .github/plans/plan-x.md', 'node .github\\scripts\\verify-plan-anchors.mjs plan.md', 'pwsh -File .github/scripts/lint-plans.ps1', 'node .github/scripts/plan-risk.mjs plan.md', 'node .github/scripts/close-plan.mjs check plan.md']) assert.equal(isCheckScript(c), true, c)
  for (const c of ['node .github/scripts/close-plan.mjs apply plan.md', 'cat validate-plan.md', 'node scripts/my-validate-plan.mjs', 'mvn test']) assert.equal(isCheckScript(c), false, c)
  // Extendable per repository.
  assert.equal(isCheckScript('node tools/check-deps.mjs', errorRules({ checkScripts: ['check-deps'] })), true)

  // 854cd38e (cli-plan-reviewer, 9/12 10:42): both checks exit 1 on a plan with no MODIFICHE.
  const ps = (command, out) => ({ toolName: 'powershell', toolArgs: { command, description: 'Validate plan' }, toolResult: { resultType: 'success', textResultForLlm: `${out}\n<exited with exit code 1>` } })
  const validate = ps('node .github/scripts/validate-plan.mjs --strict .github/plans/plan-aml-1802.md', 'ERROR: sezione MODIFICHE assente')
  const anchors = ps('node .github/scripts/verify-plan-anchors.mjs .github/plans/plan-aml-1802.md', 'Nessuna ancora da verificare: MODIFICHE vuota')
  let s = { ...emptyState(), started: true }
  s = prompt2(s, '854cd38e', 'rivedi il piano')
  s = tool2(s, validate)
  assert.equal(s.turn.struggled, false)
  s = tool2(s, anchors)
  s = tool2(s, { toolName: 'view', toolArgs: { path: 'plan.md' }, toolResult: { resultType: 'success', textResultForLlm: '1. # Piano' } })
  s = prompt2(s, '854cd38e', 'ricontrolla')
  const row = s.log.at(-1)
  assert.deepEqual([row.struggled, row.reason, row.cleared, row.checkExits], [false, null, undefined, 2])

  // The same command failing a second and a third time in the same session: the third counts.
  s = tool2(s, validate)
  assert.equal(s.turn.struggled, false, 'second failure: still a verdict')
  s = prompt2(s, '854cd38e', 'ancora')
  s = tool2(s, validate)
  assert.deepEqual([s.turn.struggled, s.turn.reason], [true, 'exit_code'])
  s = prompt2(s, 'next0001', 'go')
  assert.deepEqual([s.log.at(-1).struggled, s.log.at(-1).reason, s.log.at(-1).cleared], [true, 'exit_code', undefined], 'not forgiven as a final exit either')

  // Another session starts its own count.
  s = tool2(s, validate)
  assert.equal(s.turn.struggled, false)
  // An ordinary script's exit 1 is still a struggle.
  s = tool2(s, ps('node .github/scripts/build-index.mjs', 'TypeError: x is undefined'))
  assert.equal(s.turn.struggled, true)
})

// Human gate (Stefano, 2026-12-15): the choice of model and thinking effort belongs to the
// person. Whatever reaches the model (additionalContext) never asks it to change either,
// and the hooks never set one themselves.
import { modelAdvice, withRerun } from '../src/effort-guard.mjs'

test('human gate: text for the model never mentions model or effort changes', () => {
  const forbidden = /\b(model|effort|reasoning|thinking)\b/i
  for (const cloud of [false, true]) {
    for (const level of [1, 2]) {
      const text = withRerun(modelAdvice(level, { what: '3 turns in a row ended with failing commands or tests.', cloud }), 'mvn -q test')
      assert.doesNotMatch(text.replace(/^effort-guard:/, ''), forbidden, `level ${level}, cloud ${cloud}`)
    }
  }
})

test('human gate: no source file of the hooks switches model or effort by itself', () => {
  for (const f of ['effort-guard.mjs', 'rerun.mjs', 'cloud-hooks.mjs']) {
    const code = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')
    assert.doesNotMatch(code, /--model\b|--effort\b|setModel|switchModel|set_model|reasoning_effort\s*[:=]/, f)
  }
})

// --- 2026-12-23: calm run, red-then-green on test files, capture expiry ----------------------

const step = (state, ...payloads) => {
  let s = state
  for (const p of payloads) s = run('tool', p, s, 3).state
  return run('prompt', {}, s, 3, new Date(), 3)
}
const editOf = path => ({ toolName: 'edit', toolArgs: { path }, toolResult: { resultType: 'success' } })
const mvn = verdict => ({ toolName: 'bash', toolArgs: { command: 'mvn test' }, toolResult: { resultType: 'success', textResultForLlm: verdict === 'green' ? '[INFO] BUILD SUCCESS' : '[INFO] BUILD FAILURE' } })

test('calm: only turns with code changed and tests green count; other clean turns leave it where it is', () => {
  let r = step({ ...emptyState(), started: true }, editOf('src/main/java/A.java'), mvn('green'))
  assert.equal(r.state.calm, 1)
  // A planner (reads, writes a plan), a validator (only runs tests), an edit with no tests.
  for (const turn of [[editOf('plans/current-plan.md')], [mvn('green')], [editOf('src/main/java/A.java')], []]) {
    r = step(r.state, ...turn)
    assert.equal(r.state.calm, 1)
    assert.equal(r.notice, null)
  }
  r = step(r.state, editOf('web/src/app/a.component.html'), mvn('green'))
  r = step(r.state, editOf('src/main/java/A.java'), mvn('green'))
  assert.equal(r.state.calm, 3)
  assert.match(r.notice, /3 turns with code changes and green tests/)
  r = step(r.state)
  assert.equal(r.notice, null, 'the count stays at the threshold: the notice is not repeated')
  r = step(r.state, mvn('red'))
  assert.equal(r.state.calm, 0)
})

test('calm: a count made by the older rule starts again from zero', () => {
  const old = { ...emptyState(), started: true, calm: 15, log: [{ struggled: false }] }
  assert.equal(step(old).state.calm, 0)
})

test('isTestFile and isCodeFile', () => {
  for (const p of ['src/test/java/a/FooTest.java', 'src/test/resources/data.sql', 'app/foo.spec.ts', 'x.test.js', 'tests/a.mjs', 'pkg/__tests__/a.js', 'test_api.py', 'a/b_test.go', 'FooIT.java', 'e2e/login.ts']) assert.equal(isTestFile(p), true, p)
  for (const p of ['src/main/java/a/Foo.java', 'src/main/java/a/test/Helper.java', 'Audit.java', 'latest.ts', 'contest.py', 'docs/testing.md']) assert.equal(isTestFile(p), false, p)
  assert.equal(isCodeFile('src/A.java'), true)
  for (const p of ['plan.md', 'package.json', 'pom.xml', 'application.yml']) assert.equal(isCodeFile(p), false, p)
})

test('red first, then green: test files are neither rework nor re-edits, production files still are', () => {
  const testFile = 'C:\\repo\\src\\test\\java\\FooTest.java'
  const start = { ...emptyState(), started: true }
  let r = step(start, editOf(testFile), mvn('red'), editOf(testFile), mvn('green'))
  let row = r.state.log.at(-1)
  assert.deepEqual([row.tests, row.rework, row.reedits, qualityOf(row)], ['green', undefined, undefined, 1])
  // A stub in production code written before the red run and completed after it still counts.
  r = step(start, editOf('src/main/java/Foo.java'), editOf(testFile), mvn('red'), editOf('src/main/java/Foo.java'), editOf(testFile), mvn('green'))
  row = r.state.log.at(-1)
  assert.deepEqual([row.rework, row.reedits, qualityOf(row)], [true, 1, 0.4])
  // Ending red keeps the old rule.
  r = step(start, editOf(testFile), mvn('red'), editOf(testFile), mvn('red'))
  assert.deepEqual([r.state.log.at(-1).rework, r.state.log.at(-1).reedits], [true, 1])
  // Across turns of one session: red test written in one turn, completed green in the next.
  const session = { id: 'impl0001', source: 'cli' }
  const prompt = s => runHook('prompt', {}, s, 3, new Date(), 8, 'cli', { session, env: {} }).state
  let s = prompt(start)
  for (const p of [editOf(testFile), mvn('red')]) s = run('tool', p, s, 3).state
  s = prompt(s)
  for (const p of [editOf(testFile), mvn('green')]) s = run('tool', p, s, 3).state
  s = prompt(s)
  assert.deepEqual(s.log.slice(-2).map(e => [e.rework, e.reedits]), [[undefined, undefined], [undefined, undefined]])
})

test('capture: the flag switched on more than 24 hours ago is removed, the variable is not limited', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-capture-'))
  const env = { ...process.env, COPILOT_HOME: home, EFFORT_GUARD_DIR: join(home, 'st'), EFFORT_GUARD_DEBUG: '' }
  const flag = join(home, 'st', 'debug-capture')
  const dump = join(home, 'st', 'payloads.jsonl')
  const hook = extra => execFileSync('node', ['src/effort-guard.mjs', 'prompt'], { input: JSON.stringify({ sessionId: 's1', prompt: 'go' }), env: { ...env, ...extra }, encoding: 'utf8' })
  const lines = () => (existsSync(dump) ? readFileSync(dump, 'utf8').trim().split('\n').length : 0)
  mkdirSync(join(home, 'st'), { recursive: true })
  writeFileSync(flag, 'on')
  hook()
  assert.equal(lines(), 1)
  const old = new Date(Date.now() - 25 * 3_600_000)
  utimesSync(flag, old, old)
  hook()
  assert.equal(existsSync(flag), false)
  assert.equal(lines(), 1)
  hook({ EFFORT_GUARD_DEBUG: '1' })
  assert.equal(lines(), 2)
})

test('after a failed tool the advice reaches Copilot: plain text and exit code 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-exit2-'))
  const env = { ...process.env, EFFORT_GUARD_DIR: dir, EFFORT_GUARD_THRESHOLD: '1', COPILOT_AGENT_PROMPT: '', GITHUB_COPILOT_API_TOKEN: '', COPILOT_WORKSPACE_PATH: '', COPILOT_WORKSPACE_NAME: '' }
  for (const k of ['VSCODE_CRASH_REPORTER_PROCESS_TYPE', 'ELECTRON_RUN_AS_NODE']) delete env[k]
  const call = (event, payload) => spawnSync('node', ['src/effort-guard.mjs', event], { input: JSON.stringify({ sessionId: 's1', ...payload }), env, encoding: 'utf8' })
  const failure = { toolName: 'bash', toolArgs: { command: 'node build.js' }, error: 'boom' }
  call('prompt', { timestamp: 1 })
  assert.equal(call('failure', failure).status, 0, 'nothing to say yet')
  call('prompt', { timestamp: 2 })
  // errorOccurred takes no output: the warning is still there for the next event.
  const ignored = call('failure', { errorContext: 'tool_execution', error: { message: 'boom' } })
  assert.deepEqual([ignored.status, ignored.stdout], [0, ''])
  const delivered = call('failure', failure)
  assert.equal(delivered.status, 2)
  assert.match(delivered.stdout, /^effort-guard: 1 turn in a row .*Step back/)
  assert.match(delivered.stderr, /Raise the thinking/)
})

test('the classic VS Code Chat keeps the JSON output: exit code 2 would block it', () => {
  const stdout = { additionalContext: 'advice' }
  assert.equal(failureContext('failure', {}, 'vscode-chat', stdout), null)
  assert.equal(failureContext('tool', {}, 'cli', stdout), null)
  assert.equal(failureContext('failure', {}, 'cli', stdout), 'advice')
})

test('installer: PowerShell keeps the exit code of the failure hook', () => {
  const home = mkdtempSync(join(tmpdir(), 'eg-ps-'))
  execFileSync('node', ['scripts/install.mjs', '--user'], { env: { ...process.env, COPILOT_HOME: home }, encoding: 'utf8' })
  const { hooks } = JSON.parse(readFileSync(join(home, 'hooks', 'effort-guard.json'), 'utf8'))
  assert.match(hooks.postToolUseFailure[0].powershell, /failure; exit \$LASTEXITCODE$/)
  assert.doesNotMatch(hooks.postToolUse[0].powershell, /LASTEXITCODE/)
})
