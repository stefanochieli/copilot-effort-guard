// Hook file for Copilot cloud agent that keeps the repository light: one
// .github/hooks/effort-guard.json and no copied code. In the cloud sandbox each hook
// downloads the release archive once per job (GitHub hosts are reachable through the
// agent firewall), checks it and runs it; anywhere else it exits at once, so a local
// Copilot CLI that loads the same repository file does nothing twice.
//
// What the hook file pins, so that a new version changes the file (and any fingerprint
// of it, such as BipxTech's autorun-check --trust):
//   - sha:    the 40-char commit to download (archive/<sha>.tar.gz), never a movable tag;
//   - sha256: the hash of that archive; on a mismatch nothing is extracted or run.
// The tag is only a label in the cache folder name.
export const REPO = 'stefanochieli/copilot-effort-guard'

const TAG = /^v\d+\.\d+\.\d+$/
const SHA = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/

// Code and state live in a private per-user cache (umask 077, so 700), never in /tmp
// where another user could plant src/effort-guard.mjs. The cache is trusted only while
// it is owned by us, is not a symlink and carries the `.ok` marker written after the
// hash check; otherwise it is wiped and downloaded again. If anything fails the hook
// exits 0: it must never block the session.
export function cloudCommand({ ref, sha, sha256 }, event) {
  if (!TAG.test(ref)) throw new Error(`not a release tag: ${ref}`)
  if (!SHA.test(sha)) throw new Error(`not a commit sha: ${sha}`)
  if (!SHA256.test(sha256)) throw new Error(`not a sha256: ${sha256}`)
  if (!/^[a-z]+$/.test(event)) throw new Error(`bad event: ${event}`)
  const url = `https://github.com/${REPO}/archive/${sha}.tar.gz`
  return [
    '[ -n "$COPILOT_AGENT_PROMPT$GITHUB_COPILOT_API_TOKEN" ] || exit 0',
    'umask 077',
    'b="${XDG_CACHE_HOME:-$HOME/.cache}/effort-guard"',
    `d="$b/${ref}-${sha}"`,
    'ok() { [ -O "$b" ] && [ -O "$d" ] && [ ! -L "$d" ] && [ -f "$d/.ok" ]; }',
    `ok || { rm -rf "$d"; mkdir -p "$d" && curl -fsSL --max-time 20 ${url} -o "$d/a.tgz" && [ "$(sha256sum "$d/a.tgz" | cut -d" " -f1)" = ${sha256} ] && tar -xzf "$d/a.tgz" -C "$d" --strip-components=1 && rm "$d/a.tgz" && : > "$d/.ok"; } 2>/dev/null`,
    'ok || { rm -rf "$d"; exit 0; }',
    `EFFORT_GUARD_DIR="$b/state" exec node "$d/src/effort-guard.mjs" ${event}`,
    'exit 0',
  ].join('; ')
}

export function cloudHookConfig(pins) {
  // Only `bash`: the cloud sandbox is Linux, and Copilot CLI on Windows skips the entry.
  const hook = event => [{ type: 'command', bash: cloudCommand(pins, event), timeoutSec: 30 }]
  return {
    version: 1,
    hooks: {
      userPromptSubmitted: hook('prompt'),
      postToolUse: hook('tool'),
      postToolUseFailure: hook('failure'),
      errorOccurred: hook('failure'),
      agentStop: hook('stop'),
      sessionEnd: hook('end'),
    },
  }
}
