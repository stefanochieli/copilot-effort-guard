// Signals about the quality of the result (not the effort), kept per closed turn:
//   tests   'green' | 'red'   last test/build command of the turn
//   rework  true              a file it wrote was written again after a red test or a
//                             failed command (in the turn, or in the next turn of the session)
//   reedits N                 files edited again that an earlier recent turn had edited
// Test files count for neither when the turn ends with green tests: writing a test to see
// it fail and then completing it is the expected way, not rework.
//   vote    'up' | 'down'     explicit vote from the IDE panel
// Nothing here changes the streak: quality is shown next to the effort, not mixed into it.
import { createHash } from 'node:crypto'

// Tools that write files (Copilot CLI and VS Code agent names; prefix match, case-insensitive).
// Not confirmed on a real capture yet: `effort-guard payloads` lists the names that arrive.
// Whole names: a prefix would also take write_bash / write_powershell (input to a running
// shell) or any future create_* tool that writes no file of the project.
const EDIT_TOOL = /^(?:edit|create|write|str_replace|str_replace_editor|apply_patch|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|create_file|editfiles|edit_files?|write_file|notebook_edit|edit_notebook_file)$/i

export function isEditTool(tool) {
  return EDIT_TOOL.test(String(tool ?? ''))
}

// A test file, by the usual layouts: src/test/, test(s)/, __tests__/, e2e/, *.spec.ts,
// *.test.js, *Test.java, *Tests.kt, *IT.java, test_*.py, *_test.go. Anything under
// src/main/ is production code, whatever its name.
export function isTestFile(path) {
  const p = String(path ?? '')
  if (/(?:^|\/)src\/main\//i.test(p)) return false
  return (
    /(?:^|\/)(?:src\/(?:test|androidTest|integrationTest|testFixtures)|tests?|__tests__|__mocks__|e2e)\//i.test(p) ||
    /(?:\.(?:test|spec|e2e-spec|cy)\.[a-z]+|_(?:test|spec)\.(?:py|go|rb|exs?))$/i.test(p) ||
    /(?:^|\/)test_[^\/]*\.py$/i.test(p) ||
    // Case matters here: `FooIT.java` is a test, `Audit.java` is not.
    /(?:Test|Tests|TestCase|IT|Spec)\.(?:java|kt|groovy|scala|cs|swift|php)$/.test(p)
  )
}

// Source code, as opposed to documents, plans and configuration (md, json, yaml, xml...).
const CODE_FILE = /\.(?:java|kt|kts|groovy|gradle|scala|cs|fs|vb|c|cc|cpp|h|hpp|m|mm|swift|go|rs|rb|php|py|js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|dart|ex|exs|clj|lua|pl|r|sql|sh|bash|ps1|psm1|bat|cmd|html|css|scss|sass|less)$/i

export function isCodeFile(path) {
  return CODE_FILE.test(String(path ?? ''))
}

// Short hashes of the edited paths: enough to spot re-edits without storing paths.
export function hashPath(path) {
  return createHash('sha1').update(String(path).toLowerCase()).digest('hex').slice(0, 10)
}

export function editedFiles(args, ignore = [], cwd = null) {
  return [...new Set(editedPaths(args, ignore, cwd).map(hashPath))]
}

// The paths of the project a call writes, with their own letter case. Paths under one of the `ignore` prefixes (bookkeeping files, see REEDIT_IGNORE in
// benign.mjs) are left out: rewriting them is the queue's routine, not rework.
export function editedPaths(args, ignore = [], cwd = null) {
  if (!args || typeof args !== 'object') return []
  const raw = []
  for (const k of ['path', 'filePath', 'file_path', 'file', 'filename', 'target_file']) {
    if (typeof args[k] === 'string') raw.push(args[k])
  }
  for (const k of ['files', 'filePaths', 'paths']) {
    if (Array.isArray(args[k])) for (const f of args[k]) if (typeof f === 'string') raw.push(f)
  }
  if (typeof args.patch === 'string') {
    for (const m of args.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$|^\*\*\* Move to:\s*(.+?)\s*$/gm)) raw.push(m[1] ?? m[2])
  }
  const norm = p => p.replace(/\\/g, '/').replace(/^\.\//, '')
  // Files outside the working folder are not the project's (Copilot's own session files
  // such as ~/.copilot/session-state/<id>/plan.md, temp files): left out, so a session
  // that changed nothing in the repository has no re-edits. Paths inside it are made
  // relative, so `C:\repo\a.js` and `a.js` are one file.
  const root = cwd ? norm(String(cwd)).replace(/\/+$/, '').toLowerCase() + '/' : null
  const local = p => {
    let q = p
    if (root && /^(?:[a-z]:\/|\/|~\/)/i.test(p)) {
      if (!p.toLowerCase().startsWith(root)) return null
      q = p.slice(root.length)
    }
    return /(?:^|\/)\.(?:copilot|git)\//i.test(q) ? null : q
  }
  const skip = p => ignore.some(pre => p.toLowerCase().startsWith(pre) || p.toLowerCase().includes('/' + pre))
  return [...new Set(raw.slice(0, 50).map(norm).map(local).filter(p => p && !skip(p)))]
}

// 0..1 for one closed turn; null when there is no signal at all. A vote overrides the rest.
export function qualityOf(entry) {
  if (!entry) return null
  if (entry.vote === 'up') return 1
  if (entry.vote === 'down') return 0
  const signals = entry.tests || entry.rework || entry.reedits
  if (!signals) return null
  let q = 1
  if (entry.tests === 'red') q -= 0.5
  if (entry.rework) q -= 0.4
  if (entry.reedits) q -= 0.2
  return Math.max(0, Math.round(q * 100) / 100)
}

// Average quality of the last `n` turns that carry a signal, with the counts behind it.
export function qualitySummary(log, n = 20) {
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
