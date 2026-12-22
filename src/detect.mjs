// Commands whose output is worth scanning for swallowed test/build failures.
// Anything else (cat, grep, git log...) can print "FAIL" without meaning it.
const TEST_COMMAND = new RegExp(
  [
    // Also `.\mvnw.cmd`, `C:\tools\maven\bin\mvn.cmd`, `& "mvn"`, `cmd /c "mvn test"` (Windows).
    String.raw`(?:^|[\s;&|("'\\/])(?:mvnw?|gradlew?|jest|vitest|karma|pytest|tox|tsc|make)(?:\.(?:cmd|bat|exe))?(?=[\s"']|$)`,
    String.raw`\bng\s+(?:test|build|lint|e2e)\b`,
    String.raw`\b(?:go|cargo|dotnet)\s+(?:test|build)\b`,
  ].join('|'),
)

// Text a runner prints when it failed but the exit code was swallowed
// (`npm test || true`) or the failure is reported without a non-zero exit.
// Counts must be non-zero: "Tests: 0 failed, 5 passed" is a green run.
const FAILURE_PATTERNS = [
  /\bFAIL(ED|URE)?\b/,
  /[1-9]\d*\s+failing/i,
  /\bTests?:?\s+[1-9]\d*\s+failed/i, // Jest "Tests: 1 failed", Vitest " Tests  1 failed"
  /\b[1-9]\d*\s+failed\b/i, // pytest "=== 1 failed, 2 passed", Gradle "3 tests completed, 1 failed"
  /\bFailures:\s*[1-9]/, // Maven "Tests run: 3, Failures: 1"
  /\bErrors:\s*[1-9]/, // Maven
  /\berror TS\d+/, // tsc
  /assertionerror/i,
  /BUILD FAILURE/i,
  /[✗✖]/,
]

const SCRIPT = /^(?:test|t|check|build|lint|e2e)(?::\S*)?$/
const PACKAGE_MANAGER = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/i
const WRAPPER = /^(?:sudo|time|nice|env|cross-env|command|exec)$/i
const MAX_COMMAND = 4000
const MAX_TEXT = 100_000

// `npm test`, `npm.cmd run build`, `npm t`, `pnpm -r test`, `npm --prefix web test`.
// Done on tokens, not with a regex: a pattern with nested repetition over the flags
// backtracks exponentially on a long `npm --a --a --a ...` line.
function packageScript(segment) {
  const tokens = segment.trim().split(/\s+/)
  // Skip a few wrappers: `sudo npm test`, `time npm test`, `CI=1 npm test`, `env CI=1 npm test`.
  let start = 0
  while (start < 4 && (WRAPPER.test(tokens[start] ?? '') || /^\w+=/.test(tokens[start] ?? ''))) start++
  tokens.splice(0, start)
  if (!PACKAGE_MANAGER.test(tokens[0] ?? '')) return false
  let afterFlag = false
  for (const tok of tokens.slice(1, 12)) {
    if (tok.startsWith('-')) {
      afterFlag = !tok.includes('=')
      continue
    }
    if (tok === 'run') {
      afterFlag = false
      continue
    }
    if (SCRIPT.test(tok)) return true
    if (!afterFlag) return false
    afterFlag = false // the token was the value of the flag before it
  }
  return false
}

export function isTestCommand(command) {
  if (typeof command !== 'string') return false
  const cmd = command.slice(0, MAX_COMMAND)
  return TEST_COMMAND.test(cmd) || cmd.split(/[;&|()\n]+/).some(packageScript)
}

export function looksLikeTestFailure(command, text) {
  if (!isTestCommand(command) || !text) return false
  // The verdict of a runner is at the end of its output: scan a bounded tail.
  const tail = text.length > MAX_TEXT ? text.slice(-MAX_TEXT) : text
  return FAILURE_PATTERNS.some(re => re.test(tail))
}

// Exit code of a shell tool: structured fields first, then the text some hosts append
// ("exited with exit code 1", "Exit code: 1"). null when nothing says. Field names are
// not confirmed for Copilot yet: `effort-guard payloads` shows what really arrives.
export function exitCodeOf(result, text = '') {
  for (const k of ['exitCode', 'exit_code', 'returnCode', 'return_code']) {
    const v = result?.[k]
    if (Number.isInteger(v) || (typeof v === 'string' && /^-?\d+$/.test(v))) {
      return Number(v)
    }
  }
  // The verdict is the last one printed: earlier lines can quote another command's code.
  const all = [...String(text).slice(-MAX_TEXT).matchAll(/\bexit(?:ed)?(?: with)?(?: exit)? code[:=]?\s*(-?\d+)/gi)]
  return all.length ? Number(all.at(-1)[1]) : null
}

// Commands whose non-zero exit is an answer, not a failure (no match, files differ...).
const ANSWER_COMMAND = /^\s*(?:(?:\.\/)?(?:grep|egrep|rg|diff|cmp|test|findstr|where|which)\b|\[|git\s+(?:diff|grep)\b)/

export function ignoresExitCode(command) {
  const cmd = String(command ?? '').slice(0, MAX_COMMAND)
  if (ANSWER_COMMAND.test(cmd)) return true
  // `cd src && grep x`, `cat app.log | grep ERROR`: the exit code is the last command's.
  // Not for test/build lines, where an earlier part can be the one that failed.
  return !isTestCommand(cmd) && ANSWER_COMMAND.test(cmd.split(/&&|[|;\n]/).filter(s => s.trim()).at(-1) ?? '')
}

// A test/build command that ended clean: exit 0 (or unknown) and no failure text.
export function isTestSuccess(command, text, exitCode = null) {
  return isTestCommand(command) && (exitCode === null || exitCode === 0) && !looksLikeTestFailure(command, text)
}

// The verdict a Maven or Gradle run prints, read from the text alone: the last
// "BUILD SUCCESS/FAILURE" (Gradle: SUCCESSFUL/FAILED), else the last
// "Tests run: N, Failures: F, Errors: E". Works on a filtered output too
// (`mvn test | Select-String "Tests run|BUILD"`), whatever exit code the pipe reports.
// 'green' | 'red' | null when the text says nothing.
export function testVerdict(text) {
  const tail = String(text ?? '').slice(-MAX_TEXT)
  const builds = [...tail.matchAll(/\bBUILD (SUCCESS(?:FUL)?|FAILURE|FAILED)\b/g)]
  if (builds.length) return builds.at(-1)[1].startsWith('SUCCESS') ? 'green' : 'red'
  const runs = [...tail.matchAll(/\bTests run:\s*(\d+),\s*Failures:\s*(\d+)(?:,\s*Errors:\s*(\d+))?/g)]
  if (!runs.length) return null
  const last = runs.at(-1)
  return Number(last[2]) + Number(last[3] ?? 0) > 0 ? 'red' : 'green'
}

// Output of a Maven/Gradle run printed by a command that is not itself a runner (a
// script, `powershell -File test.ps1`). Only the lines as the runners print them, at the
// start of a line: Maven's "[INFO] Tests run: N, Failures: F, Errors: E, Skipped: S" plus
// "[INFO] BUILD SUCCESS|FAILURE", or Gradle's "BUILD SUCCESSFUL|FAILED in 4s". A plan or
// a report that quotes those words in a sentence or a list (validate-plan, anchors) does
// not count, nor does a command that only shows a file (cat, Get-Content, grep...).
const SHOW_FILE = /^\s*(?:cat|type|more|less|head|tail|gc|get-content|select-string|sls|grep|rg|findstr)\b/i
const MAVEN_RUN = /^(?:\[(?:INFO|ERROR|WARNING)\] )?Tests run: \d+, Failures: \d+, Errors: \d+, Skipped: \d+/m
const MAVEN_BUILD = /^(?:\[(?:INFO|ERROR)\] )?BUILD (?:SUCCESS|FAILURE)\s*$/m
const GRADLE_BUILD = /^BUILD (?:SUCCESSFUL|FAILED) in \d/m
export function printsTestRun(command, text) {
  if (SHOW_FILE.test(String(command ?? ''))) return false
  const tail = String(text ?? '').slice(-MAX_TEXT)
  return (MAVEN_RUN.test(tail) && MAVEN_BUILD.test(tail)) || (GRADLE_BUILD.test(tail) && /\btests? completed\b|\bTest.*(?:PASSED|FAILED)\b/.test(tail))
}

// A long command that the shell tool left running in the background: its output and
// exit code come later, from read_bash / read_powershell ("still running after 30
// seconds ... call read_powershell with the shellId").
export function stillRunning(text) {
  const t = String(text ?? '').slice(-2000)
  return /\bstill running\b/i.test(t) || /\bread_(?:bash|powershell)\b/i.test(t)
}
