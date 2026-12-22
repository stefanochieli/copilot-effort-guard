// Tool errors that say nothing about the task being hard. Extend the defaults here,
// or per repository in .effort-guard.json:
//   { "benignErrors": ["PLAN_MISMATCH"], "probeCommands": ["javap"], "gapMinutes": 30 }
// Matching is a case-insensitive substring test on the tool output.
import { isTestCommand } from './detect.mjs'

export const BENIGN_ERRORS = [
  'view_range out of bounds', // the view tool asked for lines past the end of a file
  'too large, not read', // the view tool refused a big file
]

// A tool call refused by a permission rule (--deny-tool, a non-interactive `-p` run that
// cannot ask): a rule of the workflow, not the agent struggling. Counted apart as
// `denied`. Copilot CLI: "Permission denied and could not request permission from
// user", or a message naming the rule (`shell(Remove-Item)`), or resultType 'denied'.
// A command's own "Permission denied" (a file it cannot open) is not one of these.
export const DENIED = [
  'permission to run this tool was denied',
  'could not request permission',
  '--deny-tool',
  'denied by a deny-tool rule',
]
const DENIED_RULE = /\bdenied\b[^\n]{0,200}?\b(?:shell|write|read|url|mcp)\(/i

export function isDenied(resultType, text, failed = false) {
  const kind = String(resultType ?? '').toLowerCase()
  if (kind === 'denied' || kind === 'rejected') return true
  if (!failed) return false
  const t = String(text ?? '').slice(-TAIL)
  const low = t.toLowerCase()
  return DENIED.some(s => low.includes(s)) || DENIED_RULE.test(t)
}

// A command that is not installed (Windows exit 9009, "command not found"): the first
// one in a turn is an environment hiccup, a second one in the same turn counts.
export const MISSING_COMMAND = [
  'python non è stato trovato',
  'python was not found',
  'is not recognized as an internal or external command',
  'non è riconosciuto come comando interno o esterno',
  'command not found',
]
export const MISSING_EXIT_CODES = [9009, 127]

// A read-only tool (view, search, list) that looks for a path that is not there: the
// agent checking whether an optional file exists (facts.md, a plan not written yet).
// Not a struggle; counted apart as `missingReads`.
export const READ_TOOL = /^(view|read|read_file|glob|grep|rg|search|file_search|grep_search|list_dir|ls|find)$/i
export const MISSING_PATH = [
  'path does not exist',
  'does not exist',
  'no such file or directory',
  'cannot find path',
  'file not found',
  'no files matched',
  'non esiste',
  'impossibile trovare il percorso',
  // rg on a folder or file that is not there: "IO error for operation on <path>: The
  // system cannot find the file specified. (os error 2)" (os error 3: path not found).
  '(os error 2)',
  '(os error 3)',
  'cannot find the file specified',
  'cannot find the path specified',
  'impossibile trovare il file',
]

// errorOccurred (errorContext tool_execution) names no tool: a missing path in its
// message is the same look-around, reported a second time without the tool.
export function isMissingRead(tool, text) {
  const name = String(tool ?? '')
  if (name !== '' && !READ_TOOL.test(name)) return false
  const t = String(text ?? '').slice(-TAIL).toLowerCase()
  return t !== '' && MISSING_PATH.some(s => t.includes(s))
}

// Bookkeeping files a queue rewrites by design (task status, execution log): editing
// them again is not rework. Prefixes of the path relative to the repository; extend
// per repository with "reeditIgnore" in .effort-guard.json.
export const REEDIT_IGNORE = ['.github/pending-tasks/']

// Commands whose non-zero exit is an answer to a question (does it exist?), on top
// of grep/diff/test/where in detect.mjs. Matched on the first word of the command.
export const PROBE_COMMANDS = ['get-childitem', 'gci', 'ls', 'dir', 'test-path', 'get-item', 'stat']

// Flow-control scripts of a plan queue (.github/scripts): their exit 1 is the verdict of
// the check (a plan to reject, an anchor missing), the expected answer of a reviewer, not
// the agent struggling. Matched on the script's file name anywhere in the command
// (`node .github/scripts/validate-plan.mjs --strict`, `pwsh .github\scripts\lint-plans.ps1`);
// `close-plan` only with its `check` sub-command. Only when the same command fails
// CHECK_REPEAT times in one session does it count. Extendable per repository with
// "checkScripts" in .effort-guard.json (file names without extension).
export const CHECK_SCRIPTS = ['validate-plan', 'verify-plan-anchors', 'lint-plans', 'plan-risk', 'close-plan check']
export const CHECK_REPEAT = 3

export function isCheckScript(command, rules = errorRules()) {
  const c = String(command ?? '').slice(0, 2000).toLowerCase()
  if (!c) return false
  return (rules.checks ?? CHECK_SCRIPTS).some(entry => {
    const [name, ...sub] = entry.split(/\s+/)
    let from = 0
    for (;;) {
      const i = c.indexOf(name, from)
      if (i < 0) return false
      from = i + 1
      // The name must be a whole file name: after a path separator, a quote or a space,
      // and followed by a script extension or the end of the word (a plan named validate-plan.md is not it).
      const prev = i === 0 ? ' ' : c[i - 1]
      const rest = c.slice(i + name.length)
      if (!/[\s/\\"'`]/.test(prev) || !/^(?:\.(?:mjs|cjs|js|ts|ps1|sh|py|cmd|bat))?(?=$|[\s"'`;|&)])/.test(rest)) continue
      if (!sub.length) return true
      const args = rest.replace(/^(?:\.\w+)?["'`]?/, '').trim().split(/\s+/)
      if (sub.every((w, k) => args[k] === w)) return true
    }
  })
}

function lower(list) {
  return (Array.isArray(list) ? list : []).filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().toLowerCase())
}

// Defaults plus the repository's own entries.
export function errorRules(config = {}) {
  return {
    benign: [...BENIGN_ERRORS, ...lower(config.benignErrors)],
    missing: MISSING_COMMAND,
    probes: [...PROBE_COMMANDS, ...lower(config.probeCommands)],
    checks: [...CHECK_SCRIPTS, ...lower(config.checkScripts)],
    reeditIgnore: [...REEDIT_IGNORE, ...lower(config.reeditIgnore).map(s => s.replace(/\\/g, '/').replace(/^\.\//, ''))],
  }
}

const TAIL = 20_000

export function isBenignError(text, rules = errorRules()) {
  const t = String(text ?? '').slice(-TAIL).toLowerCase()
  return t !== '' && rules.benign.some(s => t.includes(s))
}

export function isMissingCommand(text, exitCode, rules = errorRules()) {
  if (MISSING_EXIT_CODES.includes(exitCode)) return true
  const t = String(text ?? '').slice(-TAIL).toLowerCase()
  return t !== '' && rules.missing.some(s => t.includes(s))
}

const firstWord = segment => String(segment ?? '').trim().split(/\s+/)[0]?.replace(/^\.\//, '').toLowerCase() ?? ''

export function isProbe(command, rules = errorRules()) {
  const cmd = String(command ?? '').slice(0, 4000)
  if (rules.probes.includes(firstWord(cmd))) return true
  // `cd web && ls dist`: the exit code is the last command's. Not for test/build lines.
  return !isTestCommand(cmd) && rules.probes.includes(firstWord(cmd.split(/&&|[|;\n]/).filter(s => s.trim()).at(-1)))
}
