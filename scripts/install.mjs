#!/usr/bin/env node
// Installs effort-guard hooks.
//   node scripts/install.mjs <repo-dir>   -> <repo-dir>/.effort-guard-hooks/ + <repo-dir>/.github/hooks/effort-guard.json (shared with the team via git)
//   node scripts/install.mjs --user       -> ~/.copilot/effort-guard/ + ~/.copilot/hooks/effort-guard.json (personal, Copilot CLI and VS Code)
//   node scripts/install.mjs --user --uninstall   (or <repo-dir> --uninstall) removes the code and hook file it wrote, keeps the recorded state
//   --no-gitignore   (repo install) do not add .effort-guard/ to the repo's .gitignore
//   node scripts/install.mjs <repo-dir> --cloud   -> only <repo-dir>/.github/hooks/effort-guard.json, for Copilot cloud agent:
//                    no code in the repo, the sandbox downloads this release at run time. The file pins the
//                    release commit and the sha256 of its archive (worked out from the tag, or give --sha <commit>
//                    and --sha256 <hash>).
import { mkdirSync, copyFileSync, writeFileSync, readFileSync, appendFileSync, rmSync, rmdirSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = process.argv[2]
const uninstall = process.argv.includes('--uninstall')

if (!target) {
  console.error('usage: node scripts/install.mjs <repo-dir> | --user')
  process.exit(1)
}

const user = target === '--user'
// Any other option in first position (--help, --uninstall, a typo) is not a folder name.
if (!user && target.startsWith('-')) {
  console.error('usage: node scripts/install.mjs <repo-dir> | --user [--uninstall] [--no-gitignore]')
  process.exit(1)
}
// A mistyped path would otherwise be created, hooks and all, and nothing would ever run them.
if (!user && !target.startsWith('-') && !uninstall && !existsSync(target)) {
  console.error(`install: no such folder: ${resolve(target)}`)
  process.exit(1)
}
const base = user ? (process.env.COPILOT_HOME ?? join(homedir(), '.copilot')) : resolve(target)
const codeDir = user ? join(base, 'effort-guard') : join(base, '.effort-guard-hooks')
const hooksDir = user ? join(base, 'hooks') : join(base, '.github', 'hooks')
const entry = user ? join(codeDir, 'effort-guard.mjs') : '.effort-guard-hooks/effort-guard.mjs'
const cmd = event => `node "${entry}" ${event}`

// Every module of src/: a hard-coded list forgets the next new file, and a missing
// import makes every hook fail without a visible error.
const SRC_FILES = readdirSync(join(root, 'src')).filter(f => f.endsWith('.mjs'))
const CODE_FILES = [...SRC_FILES, 'package.json']
// The repo's package.json, or (inside the VS Code extension's bundle) the extension's.
const versionOf = f => { try { return JSON.parse(readFileSync(f, 'utf8')).version } catch { return undefined } }
const version = versionOf(join(root, 'package.json')) ?? versionOf(join(root, '..', 'package.json'))

if (process.argv.includes('--cloud') && !user && !uninstall) {
  const { cloudHookConfig } = await import('../src/cloud-hooks.mjs')
  const { resolvePins } = await import('../src/cloud-pins.mjs')
  const opt = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
  const hooksDir = join(resolve(target), '.github', 'hooks')
  let pins
  try {
    pins = await resolvePins(`v${version}`, { sha: opt('--sha'), sha256: opt('--sha256'), cwd: root })
    cloudHookConfig(pins) // validates the pins before anything is written
  } catch (err) {
    console.error(`install: ${err.message}`)
    process.exit(1)
  }
  mkdirSync(hooksDir, { recursive: true })
  writeFileSync(join(hooksDir, 'effort-guard.json'), JSON.stringify(cloudHookConfig(pins), null, 2) + '\n')
  console.log(`config: ${join(hooksDir, 'effort-guard.json')} (Copilot cloud agent only, downloads v${version} at run time)`)
  console.log(`pinned: commit ${pins.sha}, archive sha256 ${pins.sha256}`)
  console.log('Commit it on the default branch (git add -f if .github/hooks is ignored).')
  process.exit(0)
}

if (uninstall) {
  // Only what the installer wrote: for --user the state/ folders and events.log live
  // next to the code and are kept, so a later reinstall does not lose the history.
  for (const f of CODE_FILES) {
    rmSync(join(codeDir, f), { force: true })
  }
  try {
    rmdirSync(codeDir) // only succeeds when nothing else is in there
  } catch {}
  rmSync(join(hooksDir, 'effort-guard.json'), { force: true })
  const kept = user ? `${codeDir}${existsSync(codeDir) ? ' (state and events.log kept: delete the folder to remove them)' : ''}` : 'state in .effort-guard/ is left in place'
  console.log(`removed: the code and ${join(hooksDir, 'effort-guard.json')} (${kept})`)
  process.exit(0)
}

mkdirSync(codeDir, { recursive: true })
mkdirSync(hooksDir, { recursive: true })
for (const f of SRC_FILES) {
  copyFileSync(join(root, 'src', f), join(codeDir, f))
}
// The copied files are ES modules even when the host repo is not.
// The version lets the VS Code extension update an older copy and leave a newer one alone.
writeFileSync(join(codeDir, 'package.json'), JSON.stringify({ type: 'module', version }) + '\n')

// `pwsh -c` turns any non-zero exit into 1 unless told otherwise, and the failure hook
// needs its exit code 2 to reach Copilot.
const powershell = event => (event === 'failure' ? `${cmd(event)}; exit $LASTEXITCODE` : cmd(event))
const hook = event => [{ type: 'command', bash: cmd(event), powershell: powershell(event), timeoutSec: 10 }]
const config = {
  version: 1,
  hooks: {
    userPromptSubmitted: hook('prompt'),
    postToolUse: hook('tool'),
    postToolUseFailure: hook('failure'),
    errorOccurred: hook('failure'),
    // agentStop (the agent finished answering) and sessionEnd close the session's open
    // turn, so each turn gets its row when it ends, not at the next prompt in the folder.
    // Copilot cloud agent reads only the repository's .github/hooks (and only `bash`):
    // there they print a one-line report instead.
    agentStop: hook('stop'),
    sessionEnd: hook('end'),
  },
}
writeFileSync(join(hooksDir, 'effort-guard.json'), JSON.stringify(config, null, 2) + '\n')
console.log(`installed: ${codeDir}\nconfig:    ${join(hooksDir, 'effort-guard.json')}`)
if (user) {
  console.log('\nNext: restart Copilot CLI / reload VS Code, then check it with:')
  console.log(`  node "${entry}" doctor`)
  console.log(`State is kept per working directory in ${join(codeDir, 'state')} (set EFFORT_GUARD_DIR to share one folder).`)
  if (existsSync(join(resolve(process.cwd()), '.github', 'hooks', 'effort-guard.json'))) {
    console.log('Note: this folder also has .github/hooks/effort-guard.json: that repository copy steps aside while the per-user hooks are installed (it is there for Copilot cloud agent).')
  }
} else if (!process.argv.includes('--no-gitignore')) {
  // The state is local: it must not end up in the team's repository.
  const ignore = join(base, '.gitignore')
  const current = existsSync(ignore) ? readFileSync(ignore, 'utf8') : ''
  if (!/^\/?\.effort-guard\/?\s*$/m.test(current)) {
    appendFileSync(ignore, `${current && !current.endsWith('\n') ? '\n' : ''}.effort-guard/\n`)
    console.log(`added .effort-guard/ to ${ignore} (use --no-gitignore to skip)`)
  }
}
