// Works out what the cloud hook file pins for a release: the commit sha of its tag and
// the sha256 of GitHub's archive of that commit. Used by `install.mjs --cloud` and by the
// release workflow, so the pins are never typed by hand.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { REPO } from './cloud-hooks.mjs'

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex')

// The commit a release tag points to: the local clone when it has the tag, else GitHub.
export function commitOfTag(ref, cwd, git = (args, opts) => execFileSync('git', args, { encoding: 'utf8', timeout: 30000, ...opts })) {
  for (const args of [['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], null]) {
    try {
      const out = args
        ? git(args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
        : git(['ls-remote', `https://github.com/${REPO}.git`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`])
      const sha = out.trim().split(/\s+/)[0]
      if (/^[0-9a-f]{40}$/.test(sha)) return sha
    } catch { /* try the next source */ }
  }
  throw new Error(`cannot find the commit of tag ${ref}: pass --sha <commit>`)
}

export async function archiveSha256(sha, fetchFn = fetch) {
  const res = await fetchFn(`https://github.com/${REPO}/archive/${sha}.tar.gz`)
  if (!res.ok) throw new Error(`archive of ${sha}: HTTP ${res.status}`)
  return sha256Hex(Buffer.from(await res.arrayBuffer()))
}

export async function resolvePins(ref, { sha, sha256, cwd, git, fetchFn } = {}) {
  sha ??= commitOfTag(ref, cwd, git)
  sha256 ??= await archiveSha256(sha, fetchFn)
  return { ref, sha, sha256 }
}
