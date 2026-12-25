#!/usr/bin/env node
// effort-guard for GitHub Copilot (CLI and VS Code agent hooks).
//
// Usage from a hooks file: `node src/effort-guard.mjs [event]`, with the hook
// payload on stdin. The event is taken from the payload (`hook_event_name`, VS Code)
// when present, otherwise from the argument: prompt (userPromptSubmitted),
// tool (postToolUse), failure (postToolUseFailure / errorOccurred), plus the
// commands summary, selftest and doctor.
//
// Observation only: it never denies a tool call. Payload field names are read
// defensively because Copilot delivers camelCase or snake_case depending on the
// event key casing and version.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync, statSync, renameSync, rmdirSync, rmSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { looksLikeTestFailure, isTestCommand, isTestSuccess, exitCodeOf, ignoresExitCode, testVerdict, printsTestRun, stillRunning } from './detect.mjs'
import { errorRules, isBenignError, isMissingCommand, isProbe, isMissingRead, isDenied, isCheckScript, CHECK_REPEAT } from './benign.mjs'
import { formatDoctor, renderBar } from './report.mjs'
import { redact, clip } from './redact.mjs'
import { isEditTool, editedPaths, hashPath, isTestFile, isCodeFile, qualitySummary } from './quality.mjs'
import { suggestRerun } from './rerun.mjs'

const DEFAULT_THRESHOLD = 3
const DEFAULT_CALM = 8
const CALM_RULE = 2
const LOG_LIMIT = 500
const COMMAND_LIMIT = 200
// The suggested rerun of the failed tests only: redacted and clipped like a command.
const RERUN_LIMIT = 300
const PAYLOAD_LOG_BYTES = 5_000_000
// State and logs hold commands and paths: readable by the user only (no effect on Windows).
const DIR_MODE = 0o700
const FILE_MODE = 0o600

export function pick(obj, ...keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null) {
      return obj[k]
    }
  }
  return undefined
}

// Normalises a tool payload into { tool, command, text }.
export function readTool(payload) {
  const input = pick(payload, 'toolArgs', 'tool_input', 'toolInput') ?? {}
  let parsed = typeof input === 'string' ? safeJson(input) : input
  // apply_patch sends the patch itself as a plain string, not JSON.
  if (typeof input === 'string' && input.trim() && Object.keys(parsed).length === 0 && !/^\s*[{[]/.test(input)) parsed = { patch: input }
  const result = pick(payload, 'toolResult', 'tool_response', 'toolResponse', 'tool_result') ?? {}
  let text = typeof result === 'string' ? result : pick(result, 'textResultForLlm', 'text', 'stdout', 'output') ?? ''
  // postToolUseFailure and errorOccurred carry no result: the message is in `error`
  // (a string, or { message }). Without it the benign-error rules never see the text.
  if (text === '') {
    const error = pick(payload, 'error')
    text = typeof error === 'string' ? error : pick(error, 'message') ?? ''
  }

  // Copilot CLI reports { resultType: 'success' | 'failure' | 'denied', textResultForLlm }.
  const resultType = typeof result === 'object' ? pick(result, 'resultType', 'result_type') : undefined

  return {
    resultType,
    tool: pick(payload, 'toolName', 'tool_name') ?? '',
    command: pick(parsed, 'command', 'cmd') ?? '',
    text: typeof text === 'string' ? text : JSON.stringify(text),
    args: parsed && typeof parsed === 'object' ? parsed : {},
  }
}

// Which Copilot session called the hook, and from where.
// VS Code chat payloads carry the event name (hook_event_name or hookEventName),
// snake_case tool fields (tool_name, tool_input, tool_response, tool_use_id) or
// transcript_path, even when VS Code reads the CLI-format hook file. Copilot CLI
// payloads carry none of those (sessionId, toolName, toolArgs, toolResult).
// The process that runs the hook is a second signal: VS Code's extension host
// exports ELECTRON_RUN_AS_NODE / VSCODE_CRASH_REPORTER_PROCESS_TYPE=extensionHost,
// which a shell in a terminal tab does not have.
// The terminal id (Windows Terminal, VS Code terminals) is the fallback id for a CLI
// payload without a session id. Best effort: the label is shown to the human, it
// never drives the struggle logic.
const CHAT_KEYS = ['hook_event_name', 'hookEventName', 'session_id', 'transcript_path', 'tool_name', 'tool_input', 'tool_response', 'tool_use_id']
// Variable names only: their values are never read or logged.
export const HOST_ENV = ['ELECTRON_RUN_AS_NODE', 'VSCODE_CRASH_REPORTER_PROCESS_TYPE', 'VSCODE_PID', 'VSCODE_IPC_HOOK', 'TERM_PROGRAM', 'WT_SESSION', 'COPILOT_CLI', 'COPILOT_HOME', 'COPILOT_AGENT_PROMPT', 'GITHUB_COPILOT_API_TOKEN', 'COPILOT_WORKSPACE_PATH', 'COPILOT_WORKSPACE_NAME', 'CHAIN_AGENT', 'CHAIN_PLAN', 'EFFORT_GUARD_AGENT', 'EFFORT_GUARD_PLAN']

export function hostEnv(env = process.env) {
  return HOST_ENV.filter(k => env[k] !== undefined && env[k] !== '')
}

// Tool names only the VS Code agent has (the 2026-11-02 capture on a corporate account
// showed read_file and grep_search; the CLI calls its tools bash, powershell, view, edit,
// grep, glob). A strong signal even when the payload is in the CLI format and the process
// environment says nothing. Not confirmed on more captures: `effort-guard payloads` lists
// the names that arrive.
const CHAT_TOOL = /^(run_in_terminal|read_file|grep_search|file_search|list_dir|semantic_search|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|create_file|create_directory|get_errors|runTests|run_vs_code_task|fetch_webpage|vscode_|copilot_|mcp_)/

// Copilot cloud agent: hooks run in GitHub's Linux sandbox, which sets these (names
// only, never the values). See the "Cloud agent execution environment" table of the
// GitHub hooks reference.
export function isCloud(env = process.env) {
  return Boolean(env.COPILOT_AGENT_PROMPT || env.GITHUB_COPILOT_API_TOKEN)
}

export function sessionSource(payload, env = process.env) {
  if (isCloud(env)) return 'cloud'
  // The GitHub Copilot app (desktop) runs the same CLI with TERM_PROGRAM=vscode, so it
  // would look like a VS Code terminal; only the app sets COPILOT_WORKSPACE_PATH/NAME
  // (Stefano's capture of 2026-11-30).
  if (env.COPILOT_WORKSPACE_PATH || env.COPILOT_WORKSPACE_NAME) return 'copilot-app'
  const chatTool = CHAT_TOOL.test(String(pick(payload, 'toolName', 'tool_name') ?? ''))
  const chatPayload = chatTool || CHAT_KEYS.some(k => pick(payload, k) !== undefined)
  const inTerminal = Boolean(env.TERM_PROGRAM || env.WT_SESSION || env.TERM_SESSION_ID)
  const extensionHost = env.VSCODE_CRASH_REPORTER_PROCESS_TYPE === 'extensionHost' || (Boolean(env.ELECTRON_RUN_AS_NODE) && !inTerminal)
  if (chatPayload || extensionHost) {
    return 'vscode-chat'
  }
  // A Copilot session started from the VS Code Chat panel ("Copilot" harness) runs the
  // CLI with COPILOT_HOME set and no terminal around it; the CLI typed in a terminal has
  // TERM_PROGRAM (or WT_SESSION) instead. Seen on the 2026-11-19 and 2026-11-24 captures.
  if (!inTerminal && env.COPILOT_HOME && env.COPILOT_CLI) return 'copilot@vscode'
  return env.TERM_PROGRAM === 'vscode' ? 'cli@vscode' : 'cli'
}

// Sources of the VS Code Chat panel: the classic local agent Chat and the Copilot
// harness sessions (the agent window). A session seen as one of these keeps its source.
export const CHAT_SOURCES = ['vscode-chat', 'copilot@vscode']

// Sources of the Agent lane: the Copilot harness sessions of the Chat panel (agent
// window). The classic Chat (`vscode-chat`) keeps the Chat lane: it is due to disappear
// with the Local harness, and its numbers should not mix with the agent window's.
export const AGENT_SOURCES = ['copilot@vscode']

// Sources of the App lane: the GitHub Copilot desktop app.
export const APP_SOURCES = ['copilot-app']

export function readSession(payload, env = process.env) {
  const id = pick(payload, 'session_id', 'sessionId', 'conversation_id', 'conversationId')
  const terminal = env.WT_SESSION || env.TERM_SESSION_ID || env.VSCODE_GIT_IPC_HANDLE
  const source = sessionSource(payload, env)
  const short = v => String(v).replace(/[^A-Za-z0-9]/g, '').slice(-8)
  if (id) return { id: short(id), source }
  if (terminal) return { id: `t-${short(terminal)}`, source }
  return { id: '-', source }
}

function safeJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return {}
  }
}

// Maps CLI (camelCase) and VS Code (PascalCase) event names, and our short names.
export function normaliseEvent(name) {
  switch (String(name ?? '').replace(/[_-]/g, '').toLowerCase()) {
    case 'prompt':
    case 'userpromptsubmitted':
    case 'userpromptsubmit':
      return 'prompt'
    case 'tool':
    case 'posttooluse':
      return 'tool'
    case 'failure':
    case 'posttoolusefailure':
    case 'erroroccurred':
      return 'failure'
    case 'stop':
    case 'agentstop':
      return 'stop'
    case 'end':
    case 'sessionend':
      return 'end'
    case 'summary':
      return 'summary'
    case 'selftest':
      return 'selftest'
    case 'doctor':
      return 'doctor'
    case 'status':
      return 'status'
    case 'watch':
      return 'watch'
    case 'reset':
      return 'reset'
    case 'payloads':
      return 'payloads'
    default:
      return null
  }
}

export function emptyState() {
  return { turn: { struggled: false, reason: null, command: null }, streak: 0, log: [], pendingWarning: null }
}

// Starts the evaluation again (after changing model or thinking effort): clears the
// streaks and the pending turn, keeps the history of past turns.
// Who runs the open turn: kept by a reset, so the row it becomes still names its session.
const TURN_IDENTITY = ['session', 'agent', 'plan', 'episode', 'gapMin']
export function turnIdentity(turn) {
  return Object.fromEntries(TURN_IDENTITY.filter(k => turn?.[k] !== undefined && turn?.[k] !== null).map(k => [k, turn[k]]))
}

export function resetState(state, now = new Date()) {
  return {
    ...state,
    turn: { struggled: false, reason: null, command: null, ...turnIdentity(state.turn), ended: true },
    streak: 0,
    calm: 0,
    pendingWarning: null,
    pendingRerun: null,
    started: true,
    resetAt: now.toISOString(),
    ...(state.lanes ? { lanes: Object.fromEntries(Object.entries(state.lanes).map(([k, v]) => [k, { ...v, turn: { struggled: false, reason: null, command: null, ...turnIdentity(v?.turn), ended: true }, streak: 0, calm: 0, pendingWarning: null, pendingRerun: null, started: true }])) } : {}),
  }
}

// Sessions that recently ran hooks in this folder (the streaks are shared per folder).
export function touchSession(sessions, session, now = new Date(), limit = 5) {
  const list = Array.isArray(sessions) ? sessions : []
  if (!session) return list
  const rest = list.filter(x => !(x.id === session.id && x.source === session.source))
  return [{ source: session.source, id: session.id, last: now.toISOString() }, ...rest].slice(0, limit)
}

// Copilot Chat (VS Code agent) and Copilot CLI often work in the same folder at the
// same time. Each has its own lane: its own open turn, streak and clean run, so a
// prompt in one never closes the other's turn. The turn log is shared (each entry
// says which lane wrote it) and the top-level fields mirror the lane that acted
// last, so older extensions keep working.
export const LANES = ['agent', 'chat', 'cli', 'app']
const LANE_NAME = { agent: 'Agent', chat: 'Chat', cli: 'CLI', app: 'App' }
const LANE_KEYS = ['turn', 'streak', 'calm', 'calmRule', 'pendingWarning', 'pendingRerun', 'lastPromptKey', 'recentFiles', 'started', 'sessionId', 'checkFails']

// A new episode starts after a pause (no hook of this lane for gapMinutes) or, when
// asked for, when another session takes over the lane: the streak starts from zero,
// so two struggles hours apart are not counted as one. Turns, calm run and log stay.
export const DEFAULT_GAP_MINUTES = 30

export function newEpisode(view, { last, now = new Date(), gapMinutes = DEFAULT_GAP_MINUTES, sessionId = null, resetOnSession = false } = {}) {
  const idle = last && gapMinutes > 0 ? now.getTime() - new Date(last).getTime() : 0
  const byGap = Number.isFinite(idle) && idle > gapMinutes * 60_000
  const bySession = resetOnSession && sessionId && sessionId !== '-' && view.sessionId && view.sessionId !== sessionId
  const next = sessionId && sessionId !== '-' ? { ...view, sessionId } : view
  if (!byGap && !bySession) return next
  // For a gap, the minutes of silence before the prompt (CSV gap_min), so `gap` can be checked.
  return { ...next, streak: 0, pendingWarning: null, pendingRerun: null, episode: byGap ? 'gap' : 'session', ...(byGap ? { gapMin: Math.round(idle / 60_000) } : {}) }
}

// A pause inside a turn: two tool events of the same lane more than `minutes` apart
// (an edit waiting for hours, the PC asleep). Measured on tool events only: the time
// between the end of a turn and the next prompt is the person's, and a gap there already
// starts a new episode. The longest pause of the turn is kept, in whole minutes.
export function notePause(view, { last, now = new Date(), minutes = DEFAULT_GAP_MINUTES } = {}) {
  const idle = last && minutes > 0 ? now.getTime() - new Date(last).getTime() : 0
  if (!Number.isFinite(idle) || idle <= minutes * 60_000) return view
  const pause = Math.round(idle / 60_000)
  return pause > (view.turn?.pause ?? 0) ? { ...view, turn: { ...view.turn, pause } } : view
}

// Before 0.20.0 the agent window (`copilot@vscode`) shared the Chat lane. Its turns
// and its open lane move to the Agent lane, as far as the session list can tell: log
// entries of a known agent-window session, and the Chat lane itself when its session is
// one of those (or no classic Chat session was ever seen). Idempotent.
export function splitAgentLane(state) {
  const sessions = Array.isArray(state?.sessions) ? state.sessions : []
  const agentIds = new Set(sessions.filter(x => AGENT_SOURCES.includes(x?.source)).map(x => x.id))
  if (!agentIds.size) return state
  let next = state
  const isAgent = e => e?.kind === 'chat' && agentIds.has(e.session)
  if (Array.isArray(state.log) && state.log.some(isAgent)) next = { ...next, log: state.log.map(e => (isAgent(e) ? { ...e, kind: 'agent' } : e)) }
  const chat = state.lanes?.chat
  if (chat && !state.lanes.agent && (agentIds.has(chat.sessionId) || !sessions.some(x => x?.source === 'vscode-chat'))) {
    const { chat: moved, ...rest } = state.lanes
    next = { ...next, lanes: { ...rest, agent: moved }, ...(state.lane === 'chat' ? { lane: 'agent' } : {}) }
  }
  return next
}

export function laneOf(source) {
  if (APP_SOURCES.includes(source)) return 'app'
  if (AGENT_SOURCES.includes(source)) return 'agent'
  return CHAT_SOURCES.includes(source) ? 'chat' : 'cli'
}

function laneFields(state) {
  const out = {}
  for (const k of LANE_KEYS) if (state[k] !== undefined) out[k] = state[k]
  return out
}

// The state one lane works on: its own fields plus the shared log.
export function laneView(state, lane) {
  const own = state.lanes?.[lane]
  if (own) return { ...own, turn: own.turn ?? { struggled: false, reason: null, command: null }, streak: own.streak ?? 0, log: state.log }
  // A state written before lanes existed belongs to whichever lane comes first.
  if (!state.lanes) return { ...laneFields(state), log: state.log }
  return { turn: { struggled: false, reason: null, command: null }, streak: 0, calm: 0, pendingWarning: null, fresh: true, log: state.log }
}

export function mergeLane(state, lane, next, now = new Date()) {
  const own = { ...laneFields(next), last: now.toISOString() }
  const { last, ...mirror } = own
  return { ...state, ...mirror, log: next.log, lanes: { ...(state.lanes ?? {}), [lane]: own }, lane }
}

// Pure state transitions: the CLI wrapper below only does I/O.
const SHELL_TOOL = /^(bash|shell|powershell|pwsh|run_in_terminal|runInTerminal|terminal|execute)/i
// Tools that read (or feed) a shell started earlier in the background: their output is
// the output of that shell's command (Copilot CLI: read_powershell { shellId }).
const SHELL_READ = /^(?:read|write)_(?:bash|powershell|shell)$/i
const SHELL_KEEP = 5

function shellIdOf(args, text = '') {
  const v = pick(args, 'shellId', 'shell_id', 'sessionId', 'session_id')
  if (typeof v === 'string' || typeof v === 'number') return String(v).slice(0, 64)
  const m = /\bshell ?id\b["'\s:=]{0,4}([\w-]{1,64})/i.exec(String(text).slice(-2000))
  return m ? m[1] : null
}

// Keys of the open turn carried from one tool event to the next.
const TURN_KEYS = ['testFiles', 'code', 'checkExits', 'runs', 'redRuns', 'reds', 'maxReds', 'pause', 'session', 'agent', 'plan', 'redFiles', 'fixed', 'missingReads', 'denied', 'lastShell', 'shells', 'finalExit', 'episode', 'gapMin', 'ended', 'testsVia', 'lastAt']

export function onTool(state, payload, { failed: failedEvent = false, rules = errorRules(), cwd = null } = {}) {
  // errorOccurred also reports model, system and user-input errors: only a failed
  // tool execution says anything about the task being hard.
  const errorContext = pick(payload, 'errorContext', 'error_context')
  if (errorContext !== undefined && errorContext !== 'tool_execution') {
    return state
  }
  const { tool, command: ownCommand, text, resultType, args } = readTool(payload)
  const failed = failedEvent || resultType === 'failure'

  // A call refused by a permission rule is the workflow's rule, not the agent's
  // struggle: counted apart (`denied`), never as an error or an exit code.
  if (isDenied(resultType, text, failed)) {
    return { ...state, turn: { ...state.turn, denied: (state.turn.denied ?? 0) + 1 } }
  }

  // read_powershell / read_bash: the output of a command left running in the background.
  // It is judged as that command (a long `mvn test` gives its verdict here).
  const reading = SHELL_READ.test(tool)
  const command = reading ? (state.turn.shells?.[shellIdOf(args)] ?? state.turn.lastShell ?? '') : ownCommand
  const isShell = SHELL_TOOL.test(tool) || (reading && Boolean(command))

  // Quality signals of the turn (they never change the streak): files written and the
  // outcome of the last test/build command.
  const quality = {}
  if (!failed && isEditTool(tool)) {
    const paths = editedPaths(args, rules.reeditIgnore ?? [], cwd)
    const files = [...new Set(paths.map(hashPath))]
    if (files.length) quality.files = [...new Set([...(state.turn.files ?? []), ...files])].slice(0, 200)
    const tests = paths.filter(isTestFile).map(hashPath)
    if (tests.length) quality.testFiles = [...new Set([...(state.turn.testFiles ?? []), ...tests])].slice(0, 200)
    if (paths.some(isCodeFile)) quality.code = true
    // A file edited before a red test run and edited again after it: a fix of the
    // agent's own work inside the turn, counted with the re-edits.
    const again = files.filter(f => state.turn.redFiles?.includes(f))
    if (again.length) quality.fixed = [...new Set([...(state.turn.fixed ?? []), ...again])].slice(0, 200)
  }
  // Something done after a failed exit: the failure was not the last word of the turn.
  const dropFinal = turn => {
    if (!turn.finalExit) return turn
    const { finalExit, ...rest } = turn
    return rest
  }

  if (!isShell && !failed) {
    if (quality.files) return { ...state, turn: { ...dropFinal(state.turn), ...quality } }
    return isEditTool(tool) && state.turn.finalExit ? { ...state, turn: dropFinal(state.turn) } : state
  }

  // A view/search of a path that is not there (an optional file, a plan not written
  // yet) is the agent looking around, not struggling: counted apart.
  if (failed && isMissingRead(tool, text)) {
    return { ...state, turn: { ...state.turn, missingReads: (state.turn.missingReads ?? 0) + 1 } }
  }

  const kept = command ? clip(redact(command), COMMAND_LIMIT) : ''
  // The shell command of this call, for a later read_powershell of the same shell.
  const shellTrack = {}
  if (isShell && !reading && kept) {
    shellTrack.lastShell = kept
    const id = shellIdOf(args, text)
    if (id) shellTrack.shells = Object.fromEntries([...Object.entries(state.turn.shells ?? {}).filter(([k]) => k !== id), [id, kept]].slice(-SHELL_KEEP))
  }

  const result = pick(payload, 'toolResult', 'tool_response', 'toolResponse', 'tool_result')
  const exitCode = isShell ? exitCodeOf(result && typeof result === 'object' ? result : {}, text) : null
  // Still running in the background: no verdict yet, it comes with read_powershell.
  if (isShell && !failed && exitCode === null && stillRunning(text)) {
    return { ...state, turn: { ...dropFinal(state.turn), ...shellTrack } }
  }
  // A Maven/Gradle run is recognised by its command or, when a script runs it, by
  // the summary it prints.
  const testRun = isShell && (isTestCommand(command) || printsTestRun(command, text))
  const verdict = testRun ? testVerdict(text) : null
  const badExit = exitCode !== null && exitCode !== 0 && !ignoresExitCode(command) && !isProbe(command, rules)
  // A green Maven/Gradle verdict wins over the words in the log: an app under test often
  // prints "FAILED" or "3 failed attempts" in a build that passed.
  const failureText = verdict !== 'green' && looksLikeTestFailure(command, text)
  let reason = failed ? 'tool_error' : (testRun && verdict === 'red') || failureText ? 'test_failure_pattern' : badExit && verdict !== 'green' ? 'exit_code' : null
  // Errors that say nothing about the task (benign.mjs, extendable per repository).
  // A real test/build failure is always counted.
  let missing = false
  if (reason && reason !== 'test_failure_pattern' && !testRun) {
    if (isBenignError(text, rules)) {
      reason = null
    } else if (isMissingCommand(text, exitCode, rules)) {
      missing = true
      if (!state.turn.missing) reason = null // the first one in a turn is forgiven
    }
  }
  const green = testRun && !failed && (verdict ? verdict === 'green' : isTestSuccess(command, text, exitCode))
  if (testRun) {
    // The text's own verdict (BUILD SUCCESS / Tests run: 3, Failures: 3) wins over the
    // exit code, which a pipe (`| Select-String`) can hide or change.
    quality.tests = green ? 'green' : 'red'
    quality.testsVia = isTestCommand(command) ? 'command' : 'output'
    // Test/build runs in this turn: the cloud agent has a single turn per job, so its
    // struggle is measured on red runs in a row inside the turn (see cloudWarning).
    const reds = quality.tests === 'red' ? (state.turn.reds ?? 0) + 1 : 0
    if (reds) quality.redFiles = [...new Set([...(state.turn.redFiles ?? []), ...(state.turn.files ?? [])])].slice(0, 200)
    Object.assign(quality, { runs: (state.turn.runs ?? 0) + 1, redRuns: (state.turn.redRuns ?? 0) + (reds ? 1 : 0), reds, maxReds: Math.max(state.turn.maxReds ?? 0, reds) })
    // The command that reruns only the failed tests, when the output names them.
    // Redacted: it is built from the command line, which can hold a token.
    const rerun = reds ? suggestRerun(command, text, { shell: reading ? tool.replace(/^\w+?_/, '') : tool }) : null
    quality.rerun = rerun ? clip(redact(rerun), RERUN_LIMIT) : null
  }
  // Files written before a failing shell command: written again later, they are a fix
  // of the agent's own work (rework). A failed edit call is not such an error.
  if (reason && isShell && state.turn.files?.length) quality.redFiles = [...new Set([...(quality.redFiles ?? state.turn.redFiles ?? []), ...state.turn.files])].slice(0, 200)
  const counters = Object.fromEntries(TURN_KEYS.filter(k => state.turn[k] !== undefined && k !== 'finalExit').map(k => [k, state.turn[k]]))
  const keep = { files: state.turn.files, tests: state.turn.tests, ...(state.turn.rerun ? { rerun: state.turn.rerun } : {}), ...counters, ...shellTrack, ...(missing || state.turn.missing ? { missing: true } : {}), ...quality }

  // A flow-control script (validate-plan, verify-plan-anchors, …) exiting 1 gave its
  // verdict: not a struggle, until the same command fails CHECK_REPEAT times in the same
  // session (counted across its turns, kept per lane in `checkFails`).
  let repeatedCheck = false
  if (reason && reason !== 'test_failure_pattern' && isShell && !testRun && kept && isCheckScript(command, rules)) {
    const owner = state.turn.session ?? null
    const prev = state.checkFails && (state.checkFails.s ?? null) === owner && state.checkFails.c && typeof state.checkFails.c === 'object' ? state.checkFails.c : {}
    const n = (Number(prev[kept]) || 0) + 1
    state = { ...state, checkFails: { s: owner, c: Object.fromEntries([...Object.entries(prev).filter(([k]) => k !== kept), [kept, n]].slice(-20)) } }
    if (n < CHECK_REPEAT) {
      reason = null
      keep.checkExits = (state.turn.checkExits ?? 0) + 1
    } else {
      reason = 'exit_code'
      repeatedCheck = true
    }
  }

  if (!reason) {
    // Red then green in the same turn (TDD, or a fix that worked) is not a struggle.
    // EFFORT_GUARD_RED_GREEN=0 turns this off.
    if (state.turn.struggled && state.turn.test && isShell && process.env.EFFORT_GUARD_RED_GREEN !== '0' && green) {
      return { ...state, turn: { struggled: false, reason: null, command: null, ...keep } }
    }
    // Any later shell command means the failed exit was not the turn's last word.
    return isShell || quality.files || (missing && !state.turn.missing) ? { ...state, turn: { ...dropFinal(state.turn), ...keep } } : state
  }

  const repeated = state.turn.struggled && kept && state.turn.command === kept
  const finalReason = repeated ? 'repeated_error' : reason
  // A non-zero exit (not a test run) is provisional: if nothing else runs after it and
  // the turn ends there, it was the answer of a check (validate-plan --strict finding a
  // problem), not a struggle. closeTurn restores what the turn was before it.
  const finalExit = finalReason === 'exit_code' && !repeatedCheck ? { prior: state.turn.finalExit ? state.turn.finalExit.prior : state.turn.struggled ? { reason: state.turn.reason, command: state.turn.command, test: state.turn.test } : null } : undefined

  return {
    ...state,
    // `test`: the struggle came from a test/build command, so a later green run of one clears it.
    turn: { struggled: true, reason: finalReason, command: kept || state.turn.command, test: testRun || (state.turn.struggled && state.turn.test) || undefined, ...keep, ...(finalExit ? { finalExit } : {}) },
  }
}

// Files written in this turn that one of the last RECENT_TURNS turns had written too.
const RECENT_TURNS = 3
// Only turns of the same session count: in a queue every agent is a session of its
// own, and the next agent touching the plan the previous one touched is not rework.
// Entries are { s: session, f: files }; plain arrays (before 0.21.0) have no session.
function reedits(files, recent, session = null) {
  if (!files?.length || !Array.isArray(recent)) return []
  // With a known session, entries without one (plain arrays, turns with no session id)
  // are not comparable: they may be another agent's.
  const same = recent.filter(r => (session ? !Array.isArray(r) && r?.s === session : true))
  const seen = new Set(same.flatMap(r => (Array.isArray(r) ? r : Array.isArray(r?.f) ? r.f : [])))
  return files.filter(f => seen.has(f))
}

// Closes the previous turn: updates the streak and log. Returns the warning to
// show, if the streak just reached the threshold.
export function closeTurn(state, threshold, now = new Date(), calmThreshold = DEFAULT_CALM) {
  if ((state.log.length === 0 || state.fresh) && !state.turn.struggled && state.streak === 0 && !state.started) {
    return { state: { ...state, started: true }, warning: null, notice: null }
  }
  // Nothing to log: the turn was already closed at the end of its session (sessionEnd) or
  // cleared by a reset, and no session or tool event came since. Logging it would add a
  // row with no session.
  const t0 = state.turn
  const active = t0.session || t0.files?.length || t0.runs || t0.struggled || t0.denied || t0.missingReads
  if (!active && t0.ended) {
    return { state: { ...state, started: true, turn: { struggled: false, reason: null, command: null } }, warning: null, notice: null }
  }
  // The turn ended right after a failed exit, with no other attempt: the exit was the
  // result of a check (a validator, `validate-plan --strict`), not a struggle. The turn
  // is what it was before that command. EFFORT_GUARD_FINAL_EXIT=0 turns this off.
  const finalExit = state.turn.finalExit && state.turn.reason === 'exit_code' && process.env.EFFORT_GUARD_FINAL_EXIT !== '0'
  if (finalExit) {
    const prior = state.turn.finalExit.prior
    state = { ...state, turn: { ...state.turn, struggled: Boolean(prior), reason: prior?.reason ?? null, command: prior?.command ?? null, test: prior?.test } }
  }

  // A turn whose last test/build run is green ended well: whatever failed on the way
  // (a missing file, a refused command) was not a struggle.
  // EFFORT_GUARD_RED_GREEN=0 turns this off too.
  const green = state.turn.tests === 'green' && process.env.EFFORT_GUARD_RED_GREEN !== '0'
  const struggled = Boolean(state.turn.struggled) && !green
  const reason = struggled ? state.turn.reason : null
  const command = struggled ? state.turn.command : null
  const streak = struggled ? state.streak + 1 : 0
  // The calm run suggests the task is easy, so it only counts turns that prove it: code
  // changed and tests green. A struggle resets it; other turns (reading, planning, review)
  // leave it where it is, because a clean one says nothing about how hard the task was.
  // calmRule 2: a count made by the older rule (every clean turn) starts again from zero.
  const proof = !struggled && state.turn.tests === 'green' && Boolean(state.turn.code)
  const before = state.calmRule === CALM_RULE ? (state.calm ?? 0) : 0
  const calm = struggled ? 0 : before + (proof ? 1 : 0)
  const notice =
    proof && calm === calmThreshold
      ? `effort-guard: ${calm} turns with code changes and green tests, none struggling. The task looks easy: downgrade to a lighter model or lower the thinking effort to save tokens.`
      : null
  // The row says when the turn ended: its last event (prompt or tool), not the moment it
  // is written. A turn left open until the next prompt of the lane (no agentStop or
  // sessionEnd seen) would otherwise carry that prompt's time, hours later.
  // A turn opened by an older version has no lastAt: the lane's last event is the next
  // best time (a turn of 4/12 closed on 9/12 kept 9/12 09:40 before this).
  const notAfterNow = t => (t && Number.isFinite(Date.parse(t)) && Date.parse(t) <= now.getTime() ? t : null)
  const lastAt = notAfterNow(state.turn.lastAt) ?? notAfterNow(state.last)
  const entry = { ts: lastAt ?? now.toISOString(), struggled, reason, streak }
  // Minutes of the longest silence inside the turn (see notePause): a pause or a PC
  // gone to sleep, not work.
  if (state.turn.pause) entry.pause = state.turn.pause
  if (green && state.turn.struggled) entry.cleared = state.turn.reason ?? true
  else if (finalExit) entry.cleared = 'final_exit'
  const { tests, files } = state.turn
  // Files of the project written in the turn (after the filters of editedFiles): a
  // session that changed nothing has none, and then no re-edits either.
  if (files?.length) entry.files = files.length
  if (state.turn.denied) entry.denied = state.turn.denied
  // Exits of flow-control scripts read as a verdict, not as a struggle (see onTool).
  if (state.turn.checkExits) entry.checkExits = state.turn.checkExits
  if (tests) entry.tests = tests
  // Who ran the turn: the session and agent of the prompt that opened it, not of the
  // prompt that closes it (in a queue that is the next agent).
  const turnSession = state.turn.session ?? null
  if (turnSession) entry.session = turnSession
  if (state.turn.agent) entry.agent = state.turn.agent
  if (state.turn.plan) entry.plan = state.turn.plan
  if (state.turn.missingReads) entry.missingReads = state.turn.missingReads
  // A new episode (pause, other session): it starts with this turn.
  if (state.turn.episode) entry.episode = state.turn.episode
  if (state.turn.gapMin) entry.gapMin = state.turn.gapMin
  // Re-edits: files of earlier turns of the session edited again, plus files edited
  // again after a red test run inside this turn.
  // With the tests green at the end, test files are left out: a test written to see it fail
  // and then completed is not rework. Production files written again still count.
  const exempt = new Set(tests === 'green' ? (state.turn.testFiles ?? []) : [])
  const counted = (files ?? []).filter(f => !exempt.has(f))
  const fixed = (state.turn.fixed ?? []).filter(f => !exempt.has(f))
  const again = new Set([...reedits(counted, state.recentFiles, turnSession), ...fixed]).size
  if (again) entry.reedits = again
  // Rework: the same file written again after a red test or a failed command, by the
  // same session. Inside the turn it marks this turn; when the earlier turn ended red or
  // struggling and this turn writes one of its files again, it marks that turn. What
  // the next prompt says is not read: only files and results count.
  let log = state.log
  let reworkOf = null
  if (fixed.length) entry.rework = true
  const prev = files?.length ? (state.recentFiles ?? []).findLast(r => !Array.isArray(r) && (r?.s ?? null) === turnSession) : null
  if (prev?.bad && prev.ts && prev.f?.some(f => counted.includes(f))) {
    const i = log.findLastIndex(e => e.ts === prev.ts && (e.session ?? null) === turnSession)
    if (i >= 0) {
      log = [...log]
      log[i] = { ...log[i], rework: true }
      reworkOf = { session: turnSession, ts: prev.ts }
    }
  }
  const bad = struggled || tests === 'red'
  const recentFiles = files?.length ? [...(state.recentFiles ?? []), { s: turnSession, f: files, ts: entry.ts, ...(bad ? { bad: true } : {}) }].slice(-RECENT_TURNS) : (state.recentFiles ?? []).slice(-RECENT_TURNS)
  // Two steps: first more thinking, then (if the streak keeps growing) a stronger model.
  const where = `${streak} struggling turns in a row (failed commands/tests)${command ? `, last: ${command.slice(0, 60)}` : ''}.`
  const warning =
    streak === threshold
      ? `effort-guard: ${where} Raise the thinking / reasoning effort: the task may need more deliberation.`
      : struggled && streak === threshold * 2
        ? `effort-guard: ${where} More thinking did not help: switch to a more powerful model.`
        : null

  return {
    state: {
      started: true,
      turn: { struggled: false, reason: null, command: null },
      streak,
      calm,
      calmRule: CALM_RULE,
      log: [...log, entry].slice(-LOG_LIMIT),
      pendingWarning: warning,
      // Handed to the model with the warning: the last red run's narrower command.
      pendingRerun: warning ? (state.turn.rerun ?? null) : null,
      recentFiles,
      ...(state.checkFails ? { checkFails: state.checkFails } : {}),
    },
    warning,
    notice,
    logged: true,
    reworkOf,
  }
}

export function summary(state) {
  if (state.log.length === 0) {
    return 'effort-guard: no turns logged yet.'
  }

  const struggled = state.log.filter(e => e.struggled)
  const reasons = {}
  for (const e of struggled) {
    reasons[e.reason] = (reasons[e.reason] ?? 0) + 1
  }
  const top = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0]

  const q = qualitySummary(state.log)
  const quality = q.score === null ? '' : ` Result quality ${q.score}% (${q.level}, ${q.rated} rated turns).`
  const lanes = state.lanes ? ' ' + LANES.filter(l => state.lanes[l]).map(l => `${LANE_NAME[l]}: ${state.lanes[l].streak ?? 0} in a row`).join(', ') + '.' : ''
  return `effort-guard: ${state.log.length} turns, ${struggled.length} struggling${top ? ` (most common: ${top[0]})` : ''}.${quality}${lanes}`
}

// Per-project thresholds: `.effort-guard.json` in the working directory or one of its
// parents (written by the IDE extensions, can be committed to share it with the team):
// { "threshold": 4, "calmThreshold": 10 }. The environment variables still win.
export const CONFIG_FILE = '.effort-guard.json'

export function projectConfig(cwd = activeCwd) {
  let dir = resolve(String(cwd))
  for (let i = 0; i < 10; i++) {
    const file = join(dir, CONFIG_FILE)
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      return raw && typeof raw === 'object' ? { ...raw, file } : {}
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return {} // present but unreadable: defaults, never a crash
      }
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return {}
}

const intIn = (v, min, max) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined
}

export function thresholds(env = process.env, config = {}) {
  return {
    threshold: intIn(env.EFFORT_GUARD_THRESHOLD, 1, 100) ?? intIn(config.threshold, 1, 100) ?? DEFAULT_THRESHOLD,
    calmThreshold: intIn(env.EFFORT_GUARD_CALM, 2, 1000) ?? intIn(config.calmThreshold, 2, 1000) ?? DEFAULT_CALM,
    // 0 turns the pause reset off.
    gapMinutes: intIn(env.EFFORT_GUARD_GAP_MINUTES, 0, 10080) ?? intIn(config.gapMinutes, 0, 10080) ?? DEFAULT_GAP_MINUTES,
    resetOnSession: (env.EFFORT_GUARD_RESET_ON_SESSION ?? '') !== '' ? env.EFFORT_GUARD_RESET_ON_SESSION === '1' : config.resetOnSessionChange === true,
  }
}

// True for a copy of this script outside COPILOT_HOME when the per-user hooks are installed.
// EFFORT_GUARD_REPO_HOOKS=1 keeps the repository copy active anyway.
export function repoCopyShadowed(self = fileURLToPath(import.meta.url), env = process.env) {
  if (env.EFFORT_GUARD_REPO_HOOKS === '1') return false
  const home = env.COPILOT_HOME ?? join(homedir(), '.copilot')
  try {
    // Only the copy written by `install.mjs <repo>`: the source tree (tests, npm scripts) always runs.
    return basename(dirname(self)) === '.effort-guard-hooks' && !isUnder(self, home) && existsSync(join(home, 'hooks', 'effort-guard.json'))
  } catch {
    return false
  }
}

export function copilotHome() {
  return process.env.COPILOT_HOME ?? join(homedir(), '.copilot')
}

// Windows paths are case-insensitive and may come with either slash: one project
// must map to one state folder whichever spelling the host uses.
function normaliseCwd(cwd) {
  const s = resolve(String(cwd))
  return process.platform === 'win32' ? s.replace(/\\/g, '/').toLowerCase() : s
}

function realPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(String(p))
  }
}

function under(file, dir) {
  const a = process.platform === 'win32' ? file.toLowerCase() : file
  const b = process.platform === 'win32' ? dir.toLowerCase() : dir
  const rel = relative(b, a)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

// Also true through a link: a home folder that is a junction or a symlink (redirected
// profile, subst drive) must not send the per-user state into the projects.
function isUnder(file, dir) {
  return under(file, dir) || under(realPath(file), realPath(dir))
}

// Is `a` the same file as `b`? Windows spells one path in several ways (drive letter
// case, junctions), and a plain string comparison would make the hook a silent no-op.
export function sameFile(a, b) {
  if (!a || !b) return false
  const x = realPath(a)
  const y = realPath(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

// Working directory of the session: the payload's `cwd` when it is a real folder,
// otherwise the one the process was started in.
let activeCwd = process.cwd()
export function payloadCwd(payload) {
  const c = pick(payload, 'cwd')
  try {
    return typeof c === 'string' && c && statSync(c).isDirectory() ? c : undefined
  } catch {
    return undefined
  }
}

// Per-user install (script under ~/.copilot): keep state out of the projects,
// one folder per working directory. Otherwise: .effort-guard/ in the project.
export function stateDir(cwd = activeCwd, self = fileURLToPath(import.meta.url)) {
  if (process.env.EFFORT_GUARD_DIR) {
    return process.env.EFFORT_GUARD_DIR
  }
  if (isUnder(self, copilotHome())) {
    return join(dirname(self), 'state', createHash('sha1').update(normaliseCwd(cwd)).digest('hex').slice(0, 12))
  }
  return join(cwd, '.effort-guard')
}

function statePath() {
  return join(stateDir(), 'state.json')
}

// A state file is usable only if the fields the logic touches have the right shape.
export function validState(v) {
  return Boolean(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      v.turn &&
      typeof v.turn === 'object' &&
      Array.isArray(v.log) &&
      (v.streak === undefined || Number.isFinite(v.streak)),
  )
}

// Corrupt or wrongly shaped files are moved to state.json.bad (one backup) and
// the evaluation starts again, instead of failing on every hook call.
// `repair: false` (read-only commands: doctor, status, watch, summary) never moves the
// file: they read without the lock and may catch a write in progress.
function load(path, { repair = true } = {}) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    // Only a missing file means "no state yet". A file that exists but cannot be read now
    // (locked by an antivirus, permissions) must not be overwritten by an empty one: the
    // hook gives up on this event and the history stays.
    if (!repair || err?.code === 'ENOENT') return emptyState()
    throw err
  }
  try {
    const parsed = JSON.parse(raw)
    if (validState(parsed)) {
      return { ...emptyState(), ...parsed }
    }
  } catch {}
  if (repair) {
    try {
      renameSync(path, `${path}.bad`)
    } catch {}
  }
  return emptyState()
}

// Written to a temporary file and renamed, so a reader (the IDE extensions) never
// sees a half-written file.
function save(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), { mode: FILE_MODE })
  try {
    renameSync(tmp, path)
  } catch {
    // Windows can refuse to replace a file another process has open.
    writeFileSync(path, JSON.stringify(state), { mode: FILE_MODE })
    rmSync(tmp, { force: true })
  }
}

// Serialises the read-modify-write of two hook processes (parallel tool calls,
// two sessions in one folder). Never blocks the agent for long: after ~1.5 s it
// carries on without the lock.
function withLock(path, fn) {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
  let held = false
  for (let i = 0; i < 75 && !held; i++) {
    try {
      mkdirSync(lock)
      held = true
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5000) {
          rmdirSync(lock)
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
        rmdirSync(lock)
      } catch {}
    }
  }
}

// The IDE extensions switch the capture on and off with this file next to the hooks
// (no need to restart VS Code with an environment variable). The variable still wins.
export const CAPTURE_FLAG = 'debug-capture'

// A capture switched on with the flag file stops by itself: it was easy to forget it on.
// The variable is the person's own choice and stays as long as it is set.
export const CAPTURE_HOURS = 24

function debugMode(now = Date.now()) {
  const env = process.env.EFFORT_GUARD_DEBUG
  if (env) {
    return env
  }
  try {
    const flag = join(homeDir(), CAPTURE_FLAG)
    // The flag's time stamp is when the capture was switched on.
    if (now - statSync(flag).mtimeMs < CAPTURE_HOURS * 3_600_000) return '1'
    rmSync(flag, { force: true })
  } catch {}
  return ''
}

// EFFORT_GUARD_DEBUG=1 keeps every raw payload, so the real field names of a
// Copilot version can be checked and the fixtures updated.
// Folder shared by all working directories: holds events.log (one line per hook
// call, no tool output) so "do the hooks fire at all?" can be answered.
export function homeDir(self = fileURLToPath(import.meta.url)) {
  return isUnder(self, copilotHome()) ? dirname(self) : stateDir()
}

function logEvent(event, payload, state, now = new Date(), chain = null) {
  const { id, source } = readSession(payload)
  const dir = homeDir()
  const path = join(dir, 'events.log')
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const { tool } = readTool(payload)
  // agent=: what the hook sees for this process (payload, else CHAIN_AGENT /
  // EFFORT_GUARD_AGENT); chainEnv= says whether the launcher's variable reached the hook.
  const agent = agentOf(payload) ?? agentFromEnv() ?? chain?.agent
  const chainEnv = process.env.CHAIN_AGENT !== undefined || process.env.EFFORT_GUARD_AGENT !== undefined ? 'yes' : 'no'
  // chainFile= only on prompts (the file is read there): yes when it named the agent or plan.
  const chainFile = event === 'prompt' ? ` chainFile=${chain ? 'yes' : 'no'}` : ''
  const line = `${now.toISOString()} ${event}${tool ? ` tool=${tool}` : ''} struggled=${state.turn.struggled} streak=${state.streak} session=${id} src=${source} agent=${agent ?? '-'} chainEnv=${chainEnv}${chainFile} cwd=${activeCwd}\n`
  appendFileSync(path, line, { mode: FILE_MODE })
  try {
    if (statSync(path).size > 200_000) {
      writeFileSync(path, readFileSync(path, 'utf8').split('\n').slice(-500).join('\n'))
    }
  } catch {}
}

function lastEvents(n) {
  try {
    return readFileSync(join(homeDir(), 'events.log'), 'utf8').trim().split('\n').slice(-n)
  } catch {
    return []
  }
}

// Payloads are redacted (tokens, passwords, Authorization headers) unless the
// variable is exactly "raw", and the file is rotated so it cannot grow without limit.
function debugDump(event, payload, input = {}) {
  const mode = debugMode()
  if (!mode) {
    return
  }
  const dir = stateDir()
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const path = join(dir, 'payloads.jsonl')
  // When stdin was not valid JSON the raw text is kept too, so the capture shows why.
  const extra = input.error ? { stdinError: input.error, stdinRaw: String(input.raw).slice(0, 4000) } : {}
  let line = JSON.stringify({ ts: new Date().toISOString(), event, source: sessionSource(payload), hostEnv: hostEnv(), payload, ...extra })
  if (mode !== 'raw') {
    line = redact(line)
  }
  appendFileSync(path, line + '\n', { mode: FILE_MODE })
  try {
    if (statSync(path).size > PAYLOAD_LOG_BYTES) {
      writeFileSync(path, readFileSync(path, 'utf8').split('\n').slice(-1000).join('\n'), { mode: FILE_MODE })
    }
  } catch {}
}

// Output understood by VS Code agent hooks (common output format plus
// hookSpecificOutput) and tolerated by the CLI, which ignores unknown keys.
// Two readers: `systemMessage` is for the person (who can change model or effort),
// `additionalContext` for the model, which can only change how it works.
export function warningOutput(warning, hookEventName, advice = warning) {
  return {
    systemMessage: warning,
    additionalContext: advice,
    hookSpecificOutput: { hookEventName, additionalContext: advice },
  }
}

// What the model is told when the work keeps failing: only steps it can take itself.
// Level 1 at the threshold, level 2 at twice the threshold. `cloud`: nobody answers a
// question in a cloud job, so the summary goes to the pull request instead.
export function modelAdvice(level, { what, cloud = false } = {}) {
  if (level === 1) {
    return `effort-guard: ${what} Step back before the next attempt: re-read the first error, write down a hypothesis and change approach instead of retrying the same fix.`
  }
  return cloud
    ? `effort-guard: ${what} The approach is not converging: stop editing, describe in the pull request what you tried and what still fails, and leave the decision to the reviewer.`
    : `effort-guard: ${what} The approach is not converging: stop editing, summarise for the user what you tried and what still fails, and ask how to proceed.`
}

// Appended to the advice when the last red run named its failed tests.
export function withRerun(advice, rerun) {
  return rerun ? `${advice} To rerun only the failed tests: ${rerun}` : advice
}

// Identifies one prompt: the same prompt reaching two registered hooks has the same
// session and timestamp. Without both there is no safe way to tell, so no key.
// Name of the agent (custom agent, subagent) when the host sends one. Not confirmed
// for Copilot yet: `effort-guard payloads` lists the keys that really arrive.
// An id is not a name: a sub-agent's `agentId` is a UUID (Stefano's CSV, 2026-12-02).
const ID_LIKE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[0-9]+)$/i

// The agent and the plan a launcher (run-chain) puts in the environment of the
// copilot process; the hooks inherit it when the host passes its environment on.
// Names only are logged (HOST_ENV); a plan is kept as its file name.
export function agentFromEnv(env = process.env) {
  const v = env.EFFORT_GUARD_AGENT || env.CHAIN_AGENT
  return typeof v === 'string' && v.trim() && !ID_LIKE.test(v.trim()) ? v.trim().replace(/[^\w .:@/-]/g, '').slice(0, 40) || null : null
}

export function planFromEnv(env = process.env) {
  const v = env.EFFORT_GUARD_PLAN || env.CHAIN_PLAN
  if (typeof v !== 'string' || !v.trim()) return null
  return v.trim().split(/[\\/]/).pop().replace(/[^\w .@-]/g, '').slice(0, 60) || null
}

// Fallback when the launcher's variables do not reach the hooks: a small JSON file the
// launcher writes before starting each agent, e.g. chain-logs/sessione-corrente.json:
//   { "agent": "cli-implementation", "plan": "current-plan.md", "session": "<optional>" }
// (CHAIN_AGENT / CHAIN_PLAN keys are read too). Looked for in the working folder and its
// parents and, for a queue worktree (`<project>-agent` or a git worktree), in the main
// project. With a `session` it applies to that Copilot session only; without one, only
// while it is fresh (written in the last `maxAgeHours`), so a file left behind by an old
// queue does not label later sessions. Path: EFFORT_GUARD_CHAIN_FILE or "chainFile" in
// .effort-guard.json, relative to those folders or absolute.
export const CHAIN_FILE = 'chain-logs/sessione-corrente.json'
const CHAIN_MAX_AGE_HOURS = 12

function chainDirs(cwd) {
  const dirs = []
  let dir = resolve(String(cwd))
  for (let i = 0; i < 6; i++) {
    dirs.push(dir)
    try {
      const pointer = readFileSync(join(dir, '.git'), 'utf8')
      const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/\r\n]+\s*$/m.exec(pointer)
      if (m) dirs.push(resolve(dir, m[1]))
    } catch {}
    if (/-agent$/.test(dir)) dirs.push(dir.slice(0, -'-agent'.length))
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return [...new Set(dirs)]
}

export function chainFromFile(cwd, { file = process.env.EFFORT_GUARD_CHAIN_FILE || CHAIN_FILE, session = null, now = new Date(), maxAgeHours = CHAIN_MAX_AGE_HOURS } = {}) {
  if (!cwd || !file) return null
  const candidates = isAbsolute(file) ? [file] : chainDirs(cwd).map(d => join(d, file))
  for (const path of candidates) {
    let raw, mtime
    try {
      mtime = statSync(path).mtimeMs
      raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      continue
    }
    if (!raw || typeof raw !== 'object') return null
    const owner = pick(raw, 'session', 'sessionId', 'session_id')
    const short = v => String(v).replace(/[^A-Za-z0-9]/g, '').slice(-8)
    if (owner !== undefined && owner !== '') {
      if (!session || short(owner) !== short(session)) return null
    } else if (now.getTime() - mtime > maxAgeHours * 3_600_000) {
      return null
    }
    const agent = agentFromEnv({ CHAIN_AGENT: pick(raw, 'agent', 'CHAIN_AGENT', 'agentName') })
    const plan = planFromEnv({ CHAIN_PLAN: pick(raw, 'plan', 'CHAIN_PLAN') })
    return agent || plan ? { agent, plan, file: path } : null
  }
  return null
}

export function agentOf(payload) {
  const v = pick(payload, 'agent', 'agentName', 'agent_name', 'agentId', 'agent_id', 'subagent', 'subagentType', 'subagent_type', 'chatMode')
  const name = typeof v === 'object' && v ? pick(v, 'name', 'slug', 'id') : v
  if (typeof name !== 'string' || !name.trim() || ID_LIKE.test(name.trim())) return null
  return name.trim().replace(/[^\w .:@/-]/g, '').slice(0, 40) || null
}

export function promptKey(payload) {
  const session = pick(payload, 'session_id', 'sessionId')
  const ts = pick(payload, 'timestamp')
  return session !== undefined && ts !== undefined ? `${session}|${ts}` : null
}

// Cloud agent: one prompt per job, so the streak of struggling turns never grows. The
// advice is given inside the turn instead, when the test/build runs stay red: at the
// threshold and at twice the threshold, once each.
export function cloudWarning(before, after, threshold) {
  const reds = after.turn?.reds ?? 0
  if (reds <= (before.turn?.reds ?? 0)) return null
  const what = `${reds} test/build runs in a row failed in this job.`
  if (reds === threshold) return modelAdvice(1, { what, cloud: true })
  if (reds === threshold * 2) return modelAdvice(2, { what, cloud: true })
  return null
}

// One line for the cloud agent's session log: what the job did with tests and files.
export function cloudReport(state) {
  const t = state.turn ?? {}
  const runs = t.runs ?? 0
  const tests = runs ? `${runs} test/build runs, ${t.redRuns ?? 0} red, longest red streak ${t.maxReds ?? 0}, last ${t.tests}` : 'no test/build run'
  const files = t.files?.length ?? 0
  return `effort-guard (cloud): ${tests}; ${files} file${files === 1 ? '' : 's'} edited; ${t.struggled ? `struggling (${t.reason})` : 'no open struggle'}.`
}

function progressLine(message) {
  return { type: 'progress', message }
}

export function run(event, payload, state, threshold, now = new Date(), calmThreshold = DEFAULT_CALM, lane = null, { rules = errorRules(), session = null, cloud = false, env = process.env, chain = null, cwd = null } = {}) {
  if ((event === 'end' || event === 'stop') && !cloud) {
    // The agent finished answering (agentStop) or the session is over (sessionEnd): its
    // open turn becomes a row now, not at the next prompt in this folder (the last agent
    // of a queue may have none for hours). Only the turn of that session; the next prompt
    // then finds it closed and logs nothing twice.
    const sid = session?.id && session.id !== '-' ? session.id : null
    const t = state.turn ?? {}
    const active = t.session || t.files?.length || t.runs || t.struggled || t.denied || t.missingReads
    if (!active || t.ended || (sid && t.session && t.session !== sid)) return { state, stderr: null, stdout: null, progress: null }
    // agentStop is the end of the turn: its time is the row's. sessionEnd can come much
    // later (a session left open in VS Code): the row keeps the turn's last event.
    const ending = event === 'stop' ? { ...state, turn: { ...t, lastAt: now.toISOString() } } : state
    const closed = closeTurn(ending, threshold, now, calmThreshold)
    let next = { ...closed.state, turn: { struggled: false, reason: null, command: null, ended: true } }
    if (closed.logged && lane) next = { ...next, log: [...next.log.slice(0, -1), { ...next.log.at(-1), kind: lane }] }
    if (state.sessionId) next = { ...next, sessionId: state.sessionId }
    if (state.lastPromptKey) next = { ...next, lastPromptKey: state.lastPromptKey }
    return { state: next, stderr: closed.warning, stdout: null, notice: closed.notice, reworkOf: closed.reworkOf ?? null, closedAtEnd: Boolean(closed.logged), progress: null }
  }
  if (event === 'stop' || event === 'end') {
    // Only the cloud agent gets a report: there the session log is the only place to see it.
    return { state, stderr: null, stdout: null, progress: cloud ? progressLine(cloudReport(state)) : null }
  }
  if (event === 'prompt') {
    // The same hook registered twice (user and repository files) delivers the same
    // prompt twice: closing the turn twice would see a clean turn and reset the streak.
    const key = promptKey(payload)
    if (key && state.lastPromptKey === key) {
      return { state, stderr: null, stdout: null, notice: null, duplicate: true }
    }
    const closed = closeTurn(state, threshold, now, calmThreshold)
    let next = key ? { ...closed.state, lastPromptKey: key } : closed.state
    // Not `log.length` grew: a full log (LOG_LIMIT) keeps its length when a turn is added.
    // The closed entry already carries the session and agent that ran it (closeTurn);
    // here only the lane and the episode.
    if (closed.logged && lane) next = { ...next, log: [...next.log.slice(0, -1), { ...next.log.at(-1), kind: lane }] }
    // The turn that starts now remembers who runs it.
    const sessionId = session?.id && session.id !== '-' ? session.id : null
    // Payload, then the launcher's environment, then its file (chain-logs/sessione-corrente.json).
    const agent = agentOf(payload) ?? agentFromEnv(env) ?? chain?.agent ?? null
    const plan = planFromEnv(env) ?? chain?.plan ?? null
    // A pause or a new session before this prompt: the episode starts with this turn, so
    // the row that says `gap` is the one that came after the pause, with its session.
    const episode = state.episode ?? null
    const gapMin = state.gapMin ?? null
    next = { ...next, turn: { ...next.turn, ...(sessionId ? { session: sessionId } : {}), ...(agent ? { agent } : {}), ...(plan ? { plan } : {}), ...(episode ? { episode } : {}), ...(gapMin ? { gapMin } : {}), lastAt: now.toISOString() } }
    if (state.sessionId) next = { ...next, sessionId: state.sessionId }
    // Rework is decided by closeTurn from files and results, never from the prompt text.
    return { state: next, stderr: closed.warning, stdout: null, notice: closed.notice, reworkOf: closed.reworkOf ?? null }
  }

  if (event === 'tool' || event === 'failure') {
    let next = onTool(state, payload, { failed: event === 'failure', rules, cwd })
    // A turn closed by agentStop/sessionEnd stays closed for events that change nothing
    // (a model error, a late read): they do not reopen it as a row of its own.
    if (next === state && state.turn.ended) return { state, stderr: null, stdout: null }
    // When the turn last did something: the time of its row if it is closed late.
    next = { ...next, turn: { ...next.turn, lastAt: now.toISOString() } }
    // A turn with no prompt of its own (after a reset, or a session whose prompt hook did
    // not run) still says whose work it is: the session of its first tool event.
    const sid = session?.id && session.id !== '-' ? session.id : null
    if (sid && !next.turn.session) next = { ...next, turn: { ...next.turn, session: sid } }
    // errorOccurred accepts no output: the warning waits for an event that does.
    if (isErrorEvent(payload)) return { state: next, stderr: null, stdout: null }
    // The prompt hook cannot inject context in every host, so the warning that
    // the prompt hook produced is handed over on the first tool event instead.
    if (next.pendingWarning) {
      const warning = next.pendingWarning
      const rerun = next.pendingRerun
      next = { ...next, pendingWarning: null, pendingRerun: null }
      const name = pick(payload, 'hook_event_name', 'hookEventName') ?? (event === 'failure' ? 'PostToolUseFailure' : 'PostToolUse')
      // The warning asks the person for more effort or a stronger model; the model gets
      // the steps it can take itself, by how long the streak is.
      const what = `${next.streak} turn${next.streak === 1 ? '' : 's'} in a row ended with failing commands or tests.`
      const advice = withRerun(modelAdvice(next.streak >= threshold * 2 ? 2 : 1, { what }), rerun)
      return { state: next, stderr: warning, stdout: warningOutput(warning, name, advice), delivered: true }
    }
    const cloudAdvice = cloud ? cloudWarning(state, next, threshold) : null
    const advice = cloudAdvice && withRerun(cloudAdvice, next.turn?.rerun)
    if (advice) {
      const name = pick(payload, 'hook_event_name', 'hookEventName') ?? (event === 'failure' ? 'PostToolUseFailure' : 'PostToolUse')
      return { state: next, stderr: advice, stdout: warningOutput(advice, name), progress: progressLine(advice) }
    }
    return { state: next, stderr: null, stdout: null }
  }

  return { state, stderr: null, stdout: null }
}

function isErrorEvent(payload) {
  return pick(payload, 'errorContext', 'error_context') !== undefined || pick(payload, 'hook_event_name', 'hookEventName') === 'ErrorOccurred'
}

// postToolUseFailure reads a command hook's context only with exit code 2, and appends
// stdout as it is to the failure shown to the agent (GitHub hooks reference, "Exit codes
// for command hooks"): plain text, no JSON. The classic VS Code Chat instead reads exit
// code 2 as a blocking error, so it keeps the JSON output.
export function failureContext(event, payload, source, stdout) {
  if (event !== 'failure' || source === 'vscode-chat' || isErrorEvent(payload)) return null
  return stdout?.additionalContext ?? null
}

// Strips a UTF-8 BOM (PowerShell can add one) before parsing.
export function parseInput(raw) {
  try {
    return { payload: JSON.parse(String(raw).replace(/^\uFEFF/, '') || '{}'), raw }
  } catch (err) {
    return { payload: {}, raw, error: err.message }
  }
}

function readStdin() {
  try {
    return parseInput(readFileSync(0, 'utf8'))
  } catch (err) {
    return { payload: {}, raw: '', error: err.message }
  }
}

function selftest() {
  const fail = { toolName: 'bash', toolArgs: { command: 'npm test' }, toolResult: { textResultForLlm: '2 failing' } }
  let state = emptyState()
  const out = []
  for (let i = 0; i < 4; i++) {
    state = run('prompt', {}, state, 3).state
    const r = run('tool', fail, state, 3)
    state = r.state
    if (r.stdout) out.push(r.stdout.systemMessage)
  }
  console.log(out.length === 1 ? `ok: warning raised once\n${out[0]}` : `FAILED: ${out.length} warnings`)
  process.exitCode = out.length === 1 ? 0 : 1
}

// Shape of the captured payloads (EFFORT_GUARD_DEBUG=1), without values: event names,
// keys, value types, tool names, result shapes, exit-code fields. Safe to share.
export function summarisePayloads(lines) {
  const kind = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)
  const groups = new Map()
  for (const line of lines) {
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    const p = rec.payload ?? {}
    const keys = Object.keys(p).sort().map(k => `${k}:${kind(p[k])}`).join(', ')
    const { tool, resultType, text } = readTool(p)
    const result = pick(p, 'toolResult', 'tool_response', 'toolResponse', 'tool_result')
    const resultKeys = result && typeof result === 'object' ? Object.keys(result).sort().join(', ') : result === undefined ? '' : `(${kind(result)})`
    const args = pick(p, 'toolArgs', 'tool_input', 'toolInput')
    const argKeys = args && typeof args === 'object' ? Object.keys(args).sort().join(', ') : typeof args === 'string' ? `(string) ${Object.keys(safeJson(args)).sort().join(', ')}` : ''
    const exitCode = tool ? exitCodeOf(result && typeof result === 'object' ? result : {}, text) : null
    const g = { event: rec.event, source: rec.source ?? '', hostEnv: (rec.hostEnv ?? []).join(', '), keys, tool, argKeys, resultKeys, resultType: resultType ?? '', exitCode, parseError: rec.stdinError ?? '' }
    const id = JSON.stringify(g)
    const prev = groups.get(id)
    groups.set(id, { ...g, count: (prev?.count ?? 0) + 1, last: rec.ts && (!prev?.last || rec.ts > prev.last) ? rec.ts : prev?.last ?? null })
  }
  return [...groups.values()].sort((a, b) => b.count - a.count)
}

function payloads() {
  let lines = []
  try {
    lines = readFileSync(join(stateDir(), 'payloads.jsonl'), 'utf8').trim().split('\n')
  } catch {
    return console.log('effort-guard: no payloads.jsonl here. Switch the capture on (button "Capture payloads" in the extension, or EFFORT_GUARD_DEBUG=1) and use Copilot first.')
  }
  // The capture is one file per folder: say which, and how fresh it is, so a summary
  // that looks stuck can be told apart from one read in the wrong folder.
  const stamps = lines.map(l => /"ts":"([^"]+)"/.exec(l)?.[1]).filter(Boolean).sort()
  console.log(`effort-guard payloads: ${lines.length} events captured for ${load(statePath(), { repair: false }).cwd ?? activeCwd}${stamps.length ? `, ${stamps[0]} -> ${stamps.at(-1)}` : ''}. One capture per folder (a queue worktree has its own); source = what each event looked like on its own.`)
  for (const g of summarisePayloads(lines)) {
    console.log(`${g.count}x ${g.event}${g.tool ? ` tool=${g.tool}` : ''} source=${g.source || '-'}${g.last ? ` last=${g.last}` : ''}\n   host env: ${g.hostEnv || '-'}\n   payload keys: ${g.keys}\n   tool args keys: ${g.argKeys || '-'}\n   result keys: ${g.resultKeys || '-'} resultType=${g.resultType || '-'} exitCode=${g.exitCode ?? '-'}${g.parseError ? `\n   STDIN ERROR: ${g.parseError}` : ''}`)
  }
}

function projectStates() {
  const root = join(homeDir(), 'state')
  try {
    return readdirSync(root).map(d => ({ dir: join(root, d), state: load(join(root, d, 'state.json'), { repair: false }) }))
  } catch {
    return []
  }
}

export function endHooksMissing(hooksFile) {
  try {
    const hooks = JSON.parse(readFileSync(hooksFile, 'utf8').replace(/^\uFEFF/, '')).hooks ?? {}
    return ['agentStop', 'sessionEnd'].filter(k => !hooks[k])
  } catch {
    return []
  }
}

function doctor() {
  const dir = stateDir()
  const hooksFile = join(copilotHome(), 'hooks', 'effort-guard.json')
  const found = projectStates()
  const own = existsSync(statePath()) ? [{ dir, state: load(statePath(), { repair: false }) }] : []
  const projects = (found.length ? found : own).map(p => {
    const log = p.state.log ?? []
    const struggled = log.filter(e => e.struggled)
    const reasons = {}
    for (const e of struggled) {
      reasons[e.reason] = (reasons[e.reason] ?? 0) + 1
    }
    return {
      cwd: p.state.cwd,
      dir: p.dir,
      turns: log.length,
      struggling: struggled.length,
      streak: p.state.streak,
      topReason: Object.entries(reasons).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      updated: p.state.updated ?? null,
      session: p.state.session ?? null,
    }
  })
  console.log(
    formatDoctor({
      nodeVersion: process.version,
      hooksFile,
      hooksFound: existsSync(hooksFile),
      // Hooks installed before 0.21.0 miss agentStop (and before 0.20.4 sessionEnd): each
      // turn then gets its row only at the next prompt of the folder.
      missingEndHooks: endHooksMissing(hooksFile),
      duplicateHooks: existsSync(hooksFile) && existsSync(join(activeCwd, '.github', 'hooks', 'effort-guard.json')) ? join(activeCwd, '.github', 'hooks', 'effort-guard.json') : null,
      stateDir: dir,
      stateExists: existsSync(dir),
      threshold: thresholds(process.env, projectConfig(activeCwd)).threshold,
      debug: Boolean(debugMode()),
      events: lastEvents(200),
      projects,
    }),
  )
}

function barInfo(s) {
  return {
    streak: s.streak ?? 0,
    threshold: s.threshold || thresholds(process.env, projectConfig(activeCwd)).threshold,
    calm: s.calm ?? 0,
    calmThreshold: s.calmThreshold || thresholds(process.env, projectConfig(activeCwd)).calmThreshold,
    struggling: Boolean(s.turn?.struggled),
  }
}

const useColor = () => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR

function status() {
  const s = load(statePath(), { repair: false })
  console.log(renderBar(barInfo(s), { color: useColor() }))
  console.log(`${summary(s)} | current turn ${s.turn.struggled ? `struggling (${s.turn.reason})` : 'ok'}`)
}

function reset() {
  const path = statePath()
  if (!existsSync(path)) {
    return console.log('effort-guard: nothing to reset in this folder yet.')
  }
  // Same lock as the hooks: a reset must not overwrite an event written meanwhile.
  withLock(path, () => save(path, resetState(load(path))))
  appendFileSync(join(homeDir(), 'events.log'), `${new Date().toISOString()} RESET cwd=${activeCwd}\n`)
  console.log('effort-guard: streaks reset, the evaluation starts again.')
}

// Live view for a second terminal: Copilot has no status bar a hook can draw on.
// Prints the coloured bar whenever it changes, plus the new events.log lines.
function watch() {
  let last = null
  let lastBar = null
  console.log('effort-guard watch (Ctrl+C to stop)')
  setInterval(() => {
    const bar = renderBar(barInfo(load(statePath(), { repair: false })), { color: useColor() })
    if (bar !== lastBar) {
      console.log(bar)
      lastBar = bar
    }
    const lines = lastEvents(500)
    const fresh = last === null ? lines.slice(-5) : lines.slice(lines.lastIndexOf(last) + 1)
    for (const l of fresh) {
      console.log(l)
    }
    last = lines.at(-1) ?? last
  }, 1000)
}

function main() {
  const arg = normaliseEvent(process.argv[2])

  if (arg === 'selftest') {
    return selftest()
  }
  if (arg === 'doctor') {
    return doctor()
  }
  if (arg === 'status') {
    return status()
  }
  if (arg === 'watch') {
    return watch()
  }
  if (arg === 'reset') {
    return reset()
  }
  if (arg === 'payloads') {
    return payloads()
  }
  if (arg === 'summary') {
    return console.log(summary(load(statePath(), { repair: false })))
  }

  const input = readStdin()
  const payload = input.payload
  const cwd = payloadCwd(payload)
  if (cwd) {
    activeCwd = cwd
  }
  const event = normaliseEvent(pick(payload, 'hook_event_name', 'hookEventName')) ?? arg
  if (!event) {
    return
  }
  debugDump(event, payload, input)
  const cloud = isCloud()
  // agentStop and sessionEnd close the open turn of their session (see run); in the
  // cloud they print the one-line report instead.
  // A repository copy (.effort-guard-hooks/) exists for the cloud agent; on a machine that
  // also has the per-user install it would count every event twice, so it steps aside.
  if (!cloud && repoCopyShadowed()) {
    return
  }

  const path = statePath()
  const config = projectConfig(activeCwd)
  const { threshold, calmThreshold, gapMinutes, resetOnSession } = thresholds(process.env, config)
  const rules = errorRules(config)
  withLock(path, () => {
    const before = splitAgentLane(load(path))
    const session = readSession(payload)
    // A session that already showed itself as Chat stays Chat: its prompt events carry no
    // tool name, so on their own they would look like the CLI and split one conversation
    // over two lanes.
    // The same goes for the agent window (copilot@vscode): its prompts and tools come in
    // the CLI format, but its stop event comes in the VS Code format (hookEventName,
    // stop_hook_active, transcript path), which alone reads as the classic Chat. Without
    // this the stop went to the Chat lane, found no open turn there, and the Agent turn
    // stayed open until the next session in the folder (Stefano's CSV of 2026-12-09).
    // An end event (agentStop, sessionEnd) always belongs to the lane its session worked in.
    const known = session.id === '-' ? null : (before.sessions ?? []).find(x => x.id === session.id)
    if (known?.source && known.source !== session.source && (CHAT_SOURCES.includes(known.source) || event === 'stop' || event === 'end')) session.source = known.source
    const lane = laneOf(session.source)
    const now = new Date()
    // The pause is measured on prompts only: a long build inside a turn is not a pause.
    const view = laneView(before, lane)
    const last = before.lanes ? before.lanes[lane]?.last : before.updated
    const start = event === 'prompt' ? newEpisode(view, { last, now, gapMinutes, sessionId: session.id, resetOnSession }) : event === 'tool' || event === 'failure' ? notePause(view, { last, now, minutes: gapMinutes > 0 ? gapMinutes : DEFAULT_GAP_MINUTES }) : view
    let chain = null
    if (event === 'prompt' && !agentFromEnv() && !planFromEnv()) {
      try {
        chain = chainFromFile(activeCwd, { file: process.env.EFFORT_GUARD_CHAIN_FILE || (typeof config.chainFile === 'string' && config.chainFile) || CHAIN_FILE, session: pick(payload, 'sessionId', 'session_id') ?? session.id, now })
      } catch {}
    }
    const result = run(event, payload, start, threshold, now, calmThreshold, lane, { rules, session, cloud, chain, cwd: activeCwd })
    if (result.duplicate) {
      return
    }
    // The end of a session, and a stop with nothing to close, are not activity: the lane's
    // last event stays, or a session closed hours later would hide the pause (gap).
    const idle = event === 'end' || (event === 'stop' && result.state === start)
    const activeAt = (idle && before.lanes?.[lane]?.last) || now
    result.state = { ...mergeLane(before, lane, result.state, new Date(activeAt)), cwd: activeCwd, updated: new Date().toISOString(), threshold, calmThreshold, session, sessions: touchSession(before.sessions, session), resetAt: before.resetAt }
    save(path, result.state)
    logEvent(event, payload, result.state, new Date(), chain)
    // Why a turn has a test result: the command was a runner, or its output printed a
    // Maven/Gradle summary. Redacted and clipped command, never the output.
    const turnAfter = result.state.lanes?.[lane]?.turn ?? result.state.turn
    if ((event === 'tool' || event === 'failure') && (turnAfter?.runs ?? 0) > (start.turn?.runs ?? 0)) {
      appendFileSync(join(homeDir(), 'events.log'), `${new Date().toISOString()} TESTS ${turnAfter.tests} via=${turnAfter.testsVia ?? '?'} session=${session.id} cmd=${clip(redact(readTool(payload).command || turnAfter.lastShell || ''), 80).replace(/\s+/g, ' ')}\n`)
    }
    // Which turn was marked as rework (a file written again after a red run), and by which session.
    if (result.reworkOf) {
      appendFileSync(join(homeDir(), 'events.log'), `${new Date().toISOString()} REWORK turn=${result.reworkOf.ts} session=${result.reworkOf.session} by=${session.id}\n`)
    }
    // The warning is logged once, when the prompt hook produces it; the copy handed
    // over on a tool event is the same message.
    if (result.stderr && (event === 'prompt' || result.closedAtEnd)) {
      appendFileSync(join(homeDir(), 'events.log'), `${new Date().toISOString()} WARNING ${result.stderr}\n`)
    }

    if (result.notice) {
      // Only logged and shown by the extension: it is not fed to the agent as context.
      appendFileSync(join(homeDir(), 'events.log'), `${new Date().toISOString()} INFO ${result.notice}\n`)
    }

    if (result.stderr) {
      // stderr is shown to the user; stdout JSON is offered to the agent as context.
      console.error(result.stderr)
    }
    const context = failureContext(event, payload, session.source, result.stdout)
    if (context) {
      // Nothing else on stdout: all of it reaches the agent.
      console.log(context)
      process.exitCode = 2
      return
    }
    // A progress line (one JSON object on its own line) goes to the agent's timeline and
    // is stripped before the hook output is parsed.
    if (result.progress) {
      console.log(JSON.stringify(result.progress))
    }
    if (result.stdout) {
      console.log(JSON.stringify(result.stdout))
    }
  })
}

if (sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (err) {
    // A broken observer must never break the agent.
    console.error(`effort-guard: ${err?.message ?? err}`)
  }
}
