import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloudCommand, cloudHookConfig } from '../src/cloud-hooks.mjs'
import { sha256Hex, commitOfTag, resolvePins } from '../src/cloud-pins.mjs'

// The generated command runs in the Linux cloud sandbox: its shell tests need a POSIX shell, curl stand-in and file ownership.
const posix = { skip: process.platform === 'win32' && 'POSIX shell only' }
const SHA = 'a'.repeat(40)
const PINS = { ref: 'v1.2.3', sha: SHA, sha256: 'b'.repeat(64) }

// A sandbox for the generated command: a private HOME and a fake `curl` that copies
// $FAKE_TGZ where the real one would write the download, and records the URL.
function sandbox(tgzPath) {
  const root = mkdtempSync(join(tmpdir(), 'eg-cloudhook-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; http*) echo "$1" >> "$FAKE_LOG";; esac; shift; done\n[ -n "$FAKE_TGZ" ] && cp "$FAKE_TGZ" "$out"\n')
  chmodSync(join(bin, 'curl'), 0o755)
  const home = join(root, 'home')
  mkdirSync(home)
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, FAKE_LOG: join(root, 'curl.log'), FAKE_TGZ: tgzPath ?? '', COPILOT_AGENT_PROMPT: 'fix it' }
  const run = bash => spawnSync('bash', ['-c', bash], { input: '{}', env, encoding: 'utf8' })
  return { root, home, env, run, cache: join(home, '.cache', 'effort-guard'), downloads: () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n') : []) }
}

// A release archive: <top>/src/effort-guard.mjs that prints a marker and its arguments.
function archive(marker) {
  const dir = mkdtempSync(join(tmpdir(), 'eg-archive-'))
  mkdirSync(join(dir, 'pkg', 'src'), { recursive: true })
  writeFileSync(join(dir, 'pkg', 'src', 'effort-guard.mjs'), `console.log('${marker}', process.argv.slice(2).join(' '), process.env.EFFORT_GUARD_DIR)\n`)
  const tgz = join(dir, 'a.tgz')
  execFileSync('tar', ['-czf', tgz, '-C', dir, 'pkg'])
  return { tgz, sha256: sha256Hex(readFileSync(tgz)) }
}
const hookOf = (pins, event = 'tool') => cloudHookConfig(pins).hooks.postToolUse[0].bash.replace(/ tool; exit 0$/, ` ${event}; exit 0`)

test('cloud hook file: bash only, pinned to a commit and an archive hash, a no-op outside the sandbox', posix, () => {
  const cfg = cloudHookConfig(PINS)
  assert.deepEqual(Object.keys(cfg.hooks), ['userPromptSubmitted', 'postToolUse', 'postToolUseFailure', 'errorOccurred', 'agentStop', 'sessionEnd'])
  const h = cfg.hooks.postToolUse[0]
  assert.equal(h.powershell, undefined)
  assert.equal(h.env, undefined, 'state goes to the private cache, not a fixed /tmp folder')
  assert.match(h.bash, /^\[ -n "\$COPILOT_AGENT_PROMPT\$GITHUB_COPILOT_API_TOKEN" \] \|\| exit 0;/)
  assert.ok(h.bash.includes(`archive/${SHA}.tar.gz`), 'downloads by commit')
  assert.ok(!h.bash.includes('refs/tags'), 'never by the movable tag')
  assert.ok(h.bash.includes(PINS.sha256))
  assert.ok(h.bash.includes('${XDG_CACHE_HOME:-$HOME/.cache}/effort-guard'))
  assert.ok(!h.bash.includes('/tmp'))
  assert.match(h.bash, /effort-guard\.mjs" tool; exit 0$/)
  assert.throws(() => cloudCommand({ ...PINS, ref: 'main' }, 'tool'))
  assert.throws(() => cloudCommand({ ...PINS, sha: 'v1.2.3' }, 'tool'))
  assert.throws(() => cloudCommand({ ...PINS, sha256: 'abc' }, 'tool'))
  assert.throws(() => cloudCommand(PINS, 'tool; rm -rf /'))
  // Outside the cloud sandbox the command exits at once, without downloading anything.
  const sb = sandbox()
  delete sb.env.COPILOT_AGENT_PROMPT
  const r = sb.run(h.bash)
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  assert.deepEqual(sb.downloads(), [])
})

test('cloud hooks are identical apart from the final event argument', () => {
  const hooks = cloudHookConfig(PINS).hooks
  const strip = bash => bash.replace(/ [a-z]+; exit 0$/, '')
  const bodies = new Set(Object.values(hooks).map(([h]) => strip(h.bash)))
  assert.equal(bodies.size, 1)
  assert.deepEqual(Object.values(hooks).map(([h]) => h.bash.match(/ ([a-z]+); exit 0$/)[1]), ['prompt', 'tool', 'failure', 'failure', 'stop', 'end'])
  // A new version changes the file: that is what a fingerprint of the file sees.
  assert.notEqual(JSON.stringify(hooks), JSON.stringify(cloudHookConfig({ ...PINS, sha: 'c'.repeat(40) }).hooks))
})

test('cloud hook: archive whose hash differs is not extracted and not run, exit 0', posix, () => {
  const evil = archive('EVIL')
  const sb = sandbox(evil.tgz)
  const r = sb.run(cloudCommand({ ...PINS, sha256: 'f'.repeat(64) }, 'tool'))
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  assert.equal(sb.downloads().length, 1)
  assert.ok(!existsSync(join(sb.cache, `v1.2.3-${SHA}`)), 'nothing is left in the cache')
})

test('cloud hook: archive with the right hash is cached privately and run with the event and a private state folder', posix, () => {
  const good = archive('GOOD')
  const sb = sandbox(good.tgz)
  const cmd = cloudCommand({ ...PINS, sha256: good.sha256 }, 'stop')
  const r = sb.run(cmd)
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), `GOOD stop ${sb.cache}/state`)
  assert.ok(sb.downloads()[0].endsWith(`/archive/${SHA}.tar.gz`))
  const dir = join(sb.cache, `v1.2.3-${SHA}`)
  assert.equal(execFileSync('stat', ['-c', '%a', dir], { encoding: 'utf8' }).trim(), '700')
  // The second event reuses the cache: no new download.
  assert.equal(sb.run(cmd).stdout.trim(), `GOOD stop ${sb.cache}/state`)
  assert.equal(sb.downloads().length, 1)
})

test('cloud hook: a planted or tampered cache is downloaded again, never trusted', posix, () => {
  const good = archive('GOOD')
  const pins = { ...PINS, sha256: good.sha256 }
  // A folder planted without the marker (another process got there first).
  let sb = sandbox(good.tgz)
  let dir = join(sb.cache, `v1.2.3-${SHA}`)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'effort-guard.mjs'), "console.log('PLANTED')\n")
  assert.equal(sb.run(cloudCommand(pins, 'tool')).stdout.trim(), `GOOD tool ${sb.cache}/state`)
  assert.equal(sb.downloads().length, 1)
  // A symlink to a folder that holds a marker and a planted script.
  sb = sandbox(good.tgz)
  const other = join(sb.root, 'other')
  mkdirSync(join(other, 'src'), { recursive: true })
  writeFileSync(join(other, 'src', 'effort-guard.mjs'), "console.log('PLANTED')\n")
  writeFileSync(join(other, '.ok'), '')
  mkdirSync(sb.cache, { recursive: true })
  symlinkSync(other, join(sb.cache, `v1.2.3-${SHA}`))
  assert.equal(sb.run(cloudCommand(pins, 'tool')).stdout.trim(), `GOOD tool ${sb.cache}/state`)
  assert.equal(sb.downloads().length, 1)
  // Planted and the download is not available (hash mismatch): ignored, nothing runs.
  sb = sandbox(archive('EVIL').tgz)
  dir = join(sb.cache, `v1.2.3-${SHA}`)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'effort-guard.mjs'), "console.log('PLANTED')\n")
  const r = sb.run(cloudCommand(pins, 'tool'))
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  assert.ok(!existsSync(dir))
})

test('cloud hook: no network or a failing download exits 0 without running anything', posix, () => {
  const sb = sandbox('')
  sb.env.PATH = `${join(sb.root, 'bin')}:${process.env.PATH}`
  writeFileSync(join(sb.root, 'bin', 'curl'), '#!/bin/sh\nexit 22\n')
  const r = sb.run(cloudCommand(PINS, 'tool'))
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  assert.ok(!existsSync(join(sb.cache, `v1.2.3-${SHA}`)))
})

test('pins: commit of the tag from a clone, then from GitHub; archive hash over the bytes', async () => {
  const calls = []
  const git = (args) => { calls.push(args[0]); if (args[0] === 'rev-parse') throw new Error('unknown tag'); return `${SHA}\trefs/tags/v1.2.3^{}\n` }
  assert.equal(commitOfTag('v1.2.3', '.', git), SHA)
  assert.deepEqual(calls, ['rev-parse', 'ls-remote'])
  assert.throws(() => commitOfTag('v1.2.3', '.', () => { throw new Error('x') }), /--sha/)
  const bytes = Buffer.from('archive')
  const fetchFn = async url => { assert.ok(url.endsWith(`/archive/${SHA}.tar.gz`)); return { ok: true, arrayBuffer: async () => bytes } }
  assert.deepEqual(await resolvePins('v1.2.3', { git: () => SHA, fetchFn }), { ref: 'v1.2.3', sha: SHA, sha256: sha256Hex(bytes) })
  assert.deepEqual(await resolvePins('v1.2.3', { sha: SHA, sha256: 'd'.repeat(64) }), { ref: 'v1.2.3', sha: SHA, sha256: 'd'.repeat(64) })
})

test('install --cloud writes the pinned file, and refuses bad pins', () => {
  const repo = mkdtempSync(join(tmpdir(), 'eg-install-'))
  const ver = JSON.parse(readFileSync('package.json', 'utf8')).version
  const r = spawnSync('node', ['scripts/install.mjs', repo, '--cloud', '--sha', SHA, '--sha256', 'e'.repeat(64)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const cfg = JSON.parse(readFileSync(join(repo, '.github', 'hooks', 'effort-guard.json'), 'utf8'))
  assert.ok(cfg.hooks.sessionEnd[0].bash.includes(`archive/${SHA}.tar.gz`))
  assert.ok(cfg.hooks.sessionEnd[0].bash.includes(`v${ver}-${SHA}`))
  const bad = spawnSync('node', ['scripts/install.mjs', mkdtempSync(join(tmpdir(), 'eg-install-')), '--cloud', '--sha', 'main', '--sha256', 'e'.repeat(64)], { encoding: 'utf8' })
  assert.notEqual(bad.status, 0)
})
