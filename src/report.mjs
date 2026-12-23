// Pure formatting for the `doctor` report: no I/O, so it can be tested.

const EVENT_RE = /^(\S+) (\S+?)(?: tool=(\S+))? struggled=(true|false) streak=(\d+)(?: session=(\S+) src=(\S+))?(?: agent=(\S+) chainEnv=(\S+))?(?: chainFile=(\S+))? cwd=(.*)$/

export function parseEventLine(line) {
  const warning = line.match(/^(\S+) WARNING (.*)$/)
  if (warning) {
    return { ts: warning[1], kind: 'warning', text: warning[2] }
  }
  const info = line.match(/^(\S+) INFO (.*)$/)
  if (info) {
    return { ts: info[1], kind: 'info', text: info[2] }
  }
  const m = line.match(EVENT_RE)
  if (!m) {
    return null
  }
  return { ts: m[1], kind: 'event', event: m[2], tool: m[3] ?? null, struggled: m[4] === 'true', streak: Number(m[5]), session: m[6] ?? '-', source: m[7] ?? '?', agent: m[8] && m[8] !== '-' ? m[8] : null, chainEnv: m[9] ?? null, chainFile: m[10] ?? null, cwd: m[11] }
}

export function baseName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? String(path ?? '')
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

// "12:34:56" today, "02/11 12:34" otherwise (local time).
export function formatTime(iso, now = new Date()) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) {
    return iso
  }
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  const sameDay = d.toDateString() === now.toDateString()
  return sameDay ? time : `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${time.slice(0, 5)}`
}

export function relativeAge(iso, now = new Date()) {
  const s = Math.max(0, Math.round((now - new Date(iso)) / 1000))
  if (Number.isNaN(s)) {
    return '?'
  }
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

function table(rows, headers) {
  const all = [headers, ...rows]
  const widths = headers.map((_, i) => Math.max(...all.map(r => String(r[i]).length)))
  const line = r => '  ' + r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd()
  return [line(headers), line(widths.map(w => '-'.repeat(w))), ...rows.map(line)].join('\n')
}

// projects: [{ cwd, dir, turns, struggling, topReason, streak, updated }]
export function formatDoctor(info, now = new Date()) {
  const ok = '[ok]'
  const bad = '[!!]'
  const out = []
  const section = title => out.push('', title, '-'.repeat(title.length))

  out.push('effort-guard doctor')

  section('Setup')
  out.push(`  ${ok} node ${info.nodeVersion}`)
  out.push(info.hooksFound ? `  ${ok} hooks file found` : `  ${bad} hooks file MISSING: run scripts/install.mjs --user`)
  out.push(`        ${info.hooksFile}`)
  if (info.hooksFound && info.missingEndHooks?.length) {
    out.push(`  ${bad} ${info.missingEndHooks.join(' and ')} not registered: a turn gets its row only at the next prompt in the folder. Update the hooks (extension button, or scripts/install.mjs --user)`)
  }
  if (info.duplicateHooks) {
    out.push(`  ${bad} hooks registered twice (user file and ${info.duplicateHooks}): each event runs two times; remove one of them`)
  }
  out.push(`  ${ok} threshold: ${info.threshold} struggling turns in a row`)
  out.push(`  ${info.debug ? ok : '    '} payload dump ${info.debug ? 'on' : 'off (use the extension button, or set EFFORT_GUARD_DEBUG=1)'}`)
  out.push(`        state for this folder: ${info.stateDir} (${info.stateExists ? 'exists' : 'not created yet'})`)

  const events = info.events.map(parseEventLine).filter(Boolean)
  const calls = events.filter(e => e.kind === 'event')
  const warnings = events.filter(e => e.kind === 'warning' || e.kind === 'info')

  section('Are the hooks running?')
  if (calls.length === 0) {
    out.push(`  ${bad} no hook call recorded yet.`)
    out.push('        Restart Copilot (hooks load at startup), send a prompt that uses a tool, run doctor again.')
  } else {
    const last = calls.at(-1)
    out.push(`  ${ok} last call ${relativeAge(last.ts, now)} (${formatTime(last.ts, now)}), event "${last.event}"${last.tool ? `, tool ${last.tool}` : ''}`)
    out.push('')
    out.push(
      table(
        calls.slice(-8).map(e => [formatTime(e.ts, now), e.source, e.session, e.event, e.tool ?? '-', e.struggled ? 'struggling' : 'ok', e.streak, baseName(e.cwd)]),
        ['time', 'source', 'session', 'event', 'tool', 'turn', 'streak', 'folder'],
      ),
    )
  }

  section('Sessions seen in the recent log')
  const groups = new Map()
  for (const e of calls) {
    const key = `${e.source}|${e.session}|${e.cwd}`
    const g = groups.get(key) ?? { source: e.source, session: e.session, folder: baseName(e.cwd), calls: 0, last: e.ts, streak: 0 }
    groups.set(key, { ...g, calls: g.calls + 1, last: e.ts, streak: e.streak })
  }
  if (groups.size === 0) {
    out.push('  none.')
  } else {
    out.push(
      table(
        [...groups.values()].sort((a, b) => b.last.localeCompare(a.last)).map(g => [g.source, g.session, g.folder, g.calls, g.streak, relativeAge(g.last, now)]),
        ['source', 'session', 'folder', 'calls', 'streak', 'last call'],
      ),
    )
    out.push('')
    out.push('  source: copilot@vscode = Copilot session of the VS Code Chat panel (Agent lane), vscode-chat = classic local agent chat (Chat lane), cli = Copilot CLI (cli@vscode = in a VS Code terminal), cloud = Copilot cloud agent, copilot-app = GitHub Copilot desktop app.')
    if (![...groups.values()].some(g => g.source === 'vscode-chat' || g.source === 'copilot@vscode')) {
      out.push('  No VS Code Chat call seen: Chat may not load ~/.copilot/hooks. Install in the project (node scripts/install.mjs <repo-dir>, writes .github/hooks/effort-guard.json) or add the hooks folder to chat.hookFilesLocations, then check Output > "GitHub Copilot Chat Hooks".')
    }
    out.push('  session "t-..." is the terminal tab id and "-" means the payload had no id: sessions in the same folder then share one streak.')
  }

  section('Warnings and hints')
  if (warnings.length === 0) {
    out.push('  none in the recent log.')
  } else {
    for (const w of warnings.slice(-3)) {
      out.push(`  ${w.kind === 'info' ? '[..]' : bad} ${formatTime(w.ts, now)}  ${w.text}`)
    }
  }

  section('Projects')
  if (info.projects.length === 0) {
    out.push('  no state recorded yet.')
  } else {
    const sorted = [...info.projects].sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')))
    out.push(
      table(
        sorted.map(p => [
          baseName(p.cwd ?? p.dir),
          p.turns,
          p.struggling,
          `${p.streak}/${info.threshold}`,
          p.topReason ?? '-',
          p.session ? `${p.session.source}/${p.session.id}` : '-',
          p.updated ? relativeAge(p.updated, now) : '-',
        ]),
        ['project', 'turns', 'struggling', 'streak', 'main cause', 'last session', 'last activity'],
      ),
    )
    out.push('')
    out.push('  State is per working directory: run doctor from the folder you use Copilot in to see its line first.')
  }

  return out.join('\n') + '\n'
}

const ANSI = { ok: '32', calm: '34', watch: '33', warn: '31' }
const LABEL = { ok: 'OK', calm: 'SMOOTH', watch: 'WATCH', warn: 'STRUGGLING' }

export function levelOf({ streak = 0, threshold = 3, calm = 0, calmThreshold = 8, struggling = false } = {}) {
  if (streak >= threshold) return 'warn'
  if (streak > 0 || struggling) return 'watch'
  return calm >= calmThreshold ? 'calm' : 'ok'
}

// One-line coloured bar for the terminal: "effort [##-] 2/3 WATCH". Colour only on request.
export function renderBar(info, { color = false } = {}) {
  const threshold = Math.max(1, info.threshold ?? 3)
  const segments = Math.min(threshold, 10)
  const filled = Math.min(info.streak ?? 0, segments)
  const level = levelOf({ ...info, threshold })
  const paint = text => (color ? `\x1b[${ANSI[level]}m${text}\x1b[0m` : text)
  const bar = '\u25A0'.repeat(filled) + '\u25A1'.repeat(segments - filled)
  let line = `effort ${paint(`[${bar}]`)} ${info.streak ?? 0}/${threshold} ${paint(LABEL[level])}`
  if (level === 'warn') {
    line += (info.streak ?? 0) >= threshold * 2 ? '  UPGRADE the model' : '  RAISE the thinking effort'
  } else if (level === 'calm') {
    line += `  ${info.calm} green code turns: DOWNGRADE to a lighter model or less thinking`
  }
  return line
}
