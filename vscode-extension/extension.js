'use strict'
const vscode = require('vscode')
const path = require('node:path')
const fs = require('node:fs')
const { execFile } = require('node:child_process')
const lib = require('./lib.js')

// Hooks bundled with the extension (scripts/bundle-hooks.mjs, run by vsce package).
const BUNDLED = path.join(__dirname, 'hooks')
let extensionContext = null
let hooks = null
let hooksCheckedAt = 0
let queues = null
let queuesCheckedAt = 0
let queuesFor = null

let item
let timer
let previous = null
let previousDir = null
let panel = null
let lastHtml = ''
let currentDir = null

function settings() {
  const cfg = vscode.workspace.getConfiguration('effortGuard')
  return { home: lib.copilotHome(cfg.get('copilotHome')), threshold: cfg.get('threshold') || 3, notify: cfg.get('notify') !== false }
}

function refresh() {
  const { home, threshold, notify } = settings()
  const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)
  const projects = lib.readProjects(home, folders)
  const found = lib.findState(projects, folders)
  const state = found?.state ?? null
  currentDir = found?.dir ?? null
  let view = lib.computeView(state, threshold)
  // The queue worktrees next to the open folders: looked up once a minute, like the hooks.
  if (!queues || Date.now() - queuesCheckedAt > 60000 || queuesFor !== folders.join('|')) {
    queues = folders.flatMap(f => lib.queueWorktrees(f))
    queuesCheckedAt = Date.now()
    queuesFor = folders.join('|')
  }
  view = lib.withQueueActivity(view, projects, queues)
  view.queue = lib.queueSessions(projects, queues)
  view = lib.withQueueAgents(view, found, projects, queues)
  // Checking the installed hooks reads files: once a minute is enough.
  if (!hooks || Date.now() - hooksCheckedAt > 60000) {
    hooks = lib.hooksStatus(home, path.join(BUNDLED, 'src'), folders, extensionContext.extension.packageJSON.version)
    hooksCheckedAt = Date.now()
  }
  view.hooks = hooks
  view.captureUntil = lib.captureExpiry(home)
  view.capture = view.captureUntil !== null

  item.text = view.text
  item.tooltip = view.tooltip
  // Status bar items can only use the warning/error backgrounds; the other levels tint the text.
  item.backgroundColor = view.level === 'warn' ? new vscode.ThemeColor('statusBarItem.errorBackground') : view.level === 'watch' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
  const themeColor = lib.LEVEL_THEME_COLOR[view.level]
  item.color = themeColor && view.level !== 'warn' && view.level !== 'watch' ? new vscode.ThemeColor(themeColor) : undefined

  if (panel) {
    const html = lib.renderHtml(view)
    if (html !== lastHtml) {
      panel.webview.html = html
      lastHtml = html
    }
  }

  // Compared with the previous state of the same project only: when the view moves to
  // another folder its numbers are not a change, and the first look at a project
  // (window just opened) is not news either.
  const kind = notify && previous && previousDir === currentDir ? lib.shouldNotify(previous, state, threshold) : null
  if (kind === 'warn' || kind === 'escalate') {
    vscode.window.showWarningMessage(`Effort Guard: ${view.messages[kind]}`)
  } else if (kind === 'calm') {
    vscode.window.showInformationMessage(`Effort Guard: ${view.messages.calm}`)
  }
  previous = state
  previousDir = currentDir
}

function resetEvaluation() {
  if (!currentDir) {
    vscode.window.showInformationMessage('Effort Guard: no data for this folder yet, nothing to reset.')
    return
  }
  try {
    lib.resetProject(currentDir)
    refresh()
    vscode.window.showInformationMessage('Effort Guard: evaluation restarted.')
  } catch (err) {
    vscode.window.showErrorMessage(`Effort Guard: reset failed (${err.message})`)
  }
}

function workspaceFolder() {
  const folders = vscode.workspace.workspaceFolders ?? []
  if (folders.length <= 1) return Promise.resolve(folders[0]?.uri.fsPath)
  return vscode.window.showWorkspaceFolderPick({ placeHolder: 'Project for the Effort Guard thresholds' }).then(f => f?.uri.fsPath)
}

function readHookConfig() {
  try {
    return fs.readFileSync(path.join(settings().home, 'hooks', 'effort-guard.json'), 'utf8').replace(/\r\n/g, '\n')
  } catch {
    return null
  }
}

// Installs (or updates) the per-user hooks with the installer bundled in the extension.
// Needs Node.js 20+ in the PATH: the hooks themselves run with it.
// `auto`: an update nobody asked for. Each hook call starts node again, so new code is
// picked up at once: a restart is asked only when the hook config itself changes.
function installHooks({ auto = false } = {}) {
  const installer = path.join(BUNDLED, 'scripts', 'install.mjs')
  if (!fs.existsSync(installer)) {
    vscode.window.showErrorMessage('Effort Guard: this build of the extension has no bundled hooks. Install them from the repository: node scripts/install.mjs --user')
    return
  }
  const env = { ...process.env, COPILOT_HOME: settings().home }
  const before = readHookConfig()
  const location = auto ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification
  return vscode.window.withProgress({ location, title: `Effort Guard: ${auto ? 'updating' : 'installing'} the Copilot hooks…` }, () =>
    new Promise(resolve => {
      execFile('node', [installer, '--user'], { env, timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
        hooks = null
        if (err) {
          const msg = err.code === 'ENOENT' ? 'Node.js 20 or later was not found in the PATH. Install it from https://nodejs.org and try again.' : (stderr || err.message).trim()
          vscode.window.showErrorMessage(`Effort Guard: hook install failed. ${msg}`)
        } else if (auto && readHookConfig() === before) {
          vscode.window.setStatusBarMessage(`Effort Guard: hooks updated to ${extensionContext.extension.packageJSON.version}`, 5000)
        } else {
          vscode.window.showInformationMessage('Effort Guard: hooks installed. Restart the Copilot CLI and run "Developer: Reload Window" so Copilot loads them.', 'Reload Window').then(a => a && vscode.commands.executeCommand('workbench.action.reloadWindow'))
        }
        refresh()
        resolve()
      })
    }),
  )
}

// VS Code Chat does not read ~/.copilot/hooks by itself: the folder must be listed in
// chat.hookFilesLocations. Installs the hooks if needed, then adds that folder (user setting).
async function enableChatHooks() {
  const { home } = settings()
  const dir = path.join(home, 'hooks')
  if (!fs.existsSync(path.join(dir, 'effort-guard.json'))) await installHooks()
  if (!fs.existsSync(path.join(dir, 'effort-guard.json'))) return
  try {
    const cfg = vscode.workspace.getConfiguration('chat')
    await cfg.update('hookFilesLocations', lib.withHookLocation(cfg.get('hookFilesLocations'), dir), vscode.ConfigurationTarget.Global)
    vscode.window.showInformationMessage('Effort Guard: Chat hooks enabled. Reload the window, then send a prompt in agent mode: the Chat lane appears after the first tool call.', 'Reload Window').then(a => a && vscode.commands.executeCommand('workbench.action.reloadWindow'))
  } catch (err) {
    vscode.window.showErrorMessage(`Effort Guard: could not update chat.hookFilesLocations (${err.message}). Add "${dir}": true to it by hand.`)
  }
}

// Updates an older per-user copy by itself (setting effortGuard.autoUpdateHooks). Otherwise
// offers once to install, or to update a copy that differs from the bundled one.
function offerInstall() {
  const state = extensionContext.globalState
  if (!hooks) return
  if (hooks.autoUpdate && vscode.workspace.getConfiguration('effortGuard').get('autoUpdateHooks') !== false) {
    installHooks({ auto: true })
    return
  }
  if (state.get('effortGuard.installOfferDismissed')) return
  if (!hooks.installed) {
    vscode.window.showInformationMessage('Effort Guard: the Copilot hooks are not installed, so the bar has no data. Install them now?', 'Install hooks', "Don't ask again").then(a => {
      if (a === 'Install hooks') installHooks()
      else if (a) state.update('effortGuard.installOfferDismissed', true)
    })
  } else if (hooks.outdated) {
    vscode.window.showInformationMessage('Effort Guard: the installed hooks are older than this extension. Update them?', 'Update hooks', "Don't ask again").then(a => {
      if (a === 'Update hooks') installHooks()
      else if (a) state.update('effortGuard.installOfferDismissed', true)
    })
  }
}

// Writes .effort-guard.json in the project folder, read by the hooks at every event.
async function setThresholds() {
  const folder = await workspaceFolder()
  if (!folder) {
    vscode.window.showInformationMessage('Effort Guard: open a folder first.')
    return
  }
  const current = lib.readConfig(folder)
  const threshold = await vscode.window.showInputBox({
    title: 'Effort Guard: struggling turns in a row before the warning',
    value: String(current.threshold ?? previous?.threshold ?? 3),
    validateInput: v => lib.validateThreshold(v, 1, 100),
  })
  if (threshold === undefined) return
  const calm = await vscode.window.showInputBox({
    title: 'Effort Guard: turns with code changes and green tests before suggesting a lighter model',
    value: String(current.calmThreshold ?? previous?.calmThreshold ?? 8),
    validateInput: v => lib.validateThreshold(v, 2, 1000),
  })
  if (calm === undefined) return
  try {
    const { file } = lib.writeConfig(folder, { threshold: Number(threshold), calmThreshold: Number(calm) })
    vscode.window.showInformationMessage(`Effort Guard: thresholds ${threshold} / ${calm} saved in ${path.basename(file)}; they apply from the next Copilot event. Commit the file to share them with the team.`)
  } catch (err) {
    vscode.window.showErrorMessage(`Effort Guard: could not save the thresholds (${err.message})`)
  }
}

async function exportCsv() {
  const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)
  const projects = lib.readProjects(settings().home, folders)
  if (!projects.length) {
    vscode.window.showInformationMessage('Effort Guard: nothing recorded yet.')
    return
  }
  const target = await vscode.window.showSaveDialog({ filters: { CSV: ['csv'] }, defaultUri: vscode.Uri.file(path.join(folders[0] ?? require('node:os').homedir(), 'effort-guard-history.csv')) })
  if (!target) return
  await vscode.workspace.fs.writeFile(target, Buffer.from(lib.toCsv(projects), 'utf8'))
  vscode.window.showInformationMessage(`Effort Guard: history exported to ${target.fsPath}`)
}

function vote(kind) {
  if (!currentDir) {
    vscode.window.showInformationMessage('Effort Guard: no turn recorded for this folder yet.')
    return
  }
  try {
    const v = lib.voteLast(currentDir, kind)
    refresh()
    vscode.window.setStatusBarMessage(v ? `Effort Guard: last turn marked ${v === 'up' ? 'good' : 'bad'}` : 'Effort Guard: vote removed', 3000)
  } catch (err) {
    vscode.window.showErrorMessage(`Effort Guard: vote failed (${err.message})`)
  }
}

// Payload capture: the switch, and the summary to paste back (field names and types only).
function toggleCapture() {
  const { home } = settings()
  try {
    const on = lib.setCapture(home, !lib.captureOn(home))
    lastHtml = ''
    refresh()
    vscode.window.showInformationMessage(
      on
        ? 'Effort Guard: payload capture is on. Use Copilot in Chat and in the CLI for a few prompts (with a tool each), then press "Copy payload summary". It switches itself off after 24 hours.'
        : 'Effort Guard: payload capture is off.',
    )
  } catch (err) {
    vscode.window.showErrorMessage(`Effort Guard: could not change the capture (${err.message})`)
  }
}

function copyPayloadSummary() {
  if (!currentDir) {
    vscode.window.showInformationMessage('Effort Guard: no data for this folder yet. Switch the capture on and use Copilot here first.')
    return
  }
  const cmd = lib.payloadSummaryCommand(settings().home, path.join(BUNDLED, 'src'), currentDir)
  if (!cmd) {
    vscode.window.showErrorMessage('Effort Guard: no hook script found. Install the hooks first.')
    return
  }
  execFile('node', cmd.args, { env: { ...process.env, ...cmd.env }, timeout: 30000, windowsHide: true }, async (err, stdout, stderr) => {
    if (err) {
      vscode.window.showErrorMessage(`Effort Guard: could not read the payloads (${(stderr || err.message).trim()})`)
      return
    }
    const text = stdout.trim()
    await vscode.env.clipboard.writeText(text)
    const doc = await vscode.workspace.openTextDocument({ content: text, language: 'plaintext' })
    await vscode.window.showTextDocument(doc, { preview: true })
    vscode.window.showInformationMessage(
      /no payloads\.jsonl/.test(text)
        ? 'Effort Guard: nothing captured for this folder yet. Switch the capture on and use Copilot (Chat and CLI) first.'
        : 'Effort Guard: payload summary copied to the clipboard (field names and types only, no values). Paste it in the chat.',
    )
  })
}

const PANEL_ACTIONS = { capture: () => toggleCapture(), payloads: () => copyPayloadSummary(), 'vote-up': () => vote('up'), 'vote-down': () => vote('down'), reset: () => resetEvaluation(), install: () => installHooks(), 'chat-hooks': () => enableChatHooks(), thresholds: () => setThresholds(), csv: () => exportCsv() }

function activate(context) {
  extensionContext = context
  item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100)
  item.command = 'workbench.view.extension.effortGuard'
  item.show()

  const channel = vscode.window.createOutputChannel('Effort Guard')
  context.subscriptions.push(
    item,
    channel,
    vscode.window.registerWebviewViewProvider('effortGuard.panel', {
      resolveWebviewView(view) {
        panel = view
        view.webview.options = { enableScripts: true }
        view.webview.onDidReceiveMessage(m => Object.hasOwn(PANEL_ACTIONS, m?.type) && PANEL_ACTIONS[m.type]())
        lastHtml = ''
        view.onDidDispose(() => {
          panel = null
        })
        refresh()
      },
    }),
    vscode.commands.registerCommand('effortGuard.reset', resetEvaluation),
    vscode.commands.registerCommand('effortGuard.toggleCapture', toggleCapture),
    vscode.commands.registerCommand('effortGuard.copyPayloadSummary', copyPayloadSummary),
    vscode.commands.registerCommand('effortGuard.installHooks', () => installHooks()),
    vscode.commands.registerCommand('effortGuard.enableChatHooks', enableChatHooks),
    vscode.commands.registerCommand('effortGuard.setThresholds', setThresholds),
    vscode.commands.registerCommand('effortGuard.exportCsv', exportCsv),
    vscode.commands.registerCommand('effortGuard.voteUp', () => vote('up')),
    vscode.commands.registerCommand('effortGuard.voteDown', () => vote('down')),
    vscode.commands.registerCommand('effortGuard.showReport', () => {
      channel.clear()
      channel.appendLine(lib.formatReport(lib.readProjects(settings().home, (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath))))
      channel.show(true)
    }),
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('effortGuard') && refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
  )

  // Instant refresh when a hook writes the state; the timer stays as a fallback
  // (watchers outside the workspace are not guaranteed on every platform).
  let pending = null
  const soon = () => {
    clearTimeout(pending)
    pending = setTimeout(refresh, 150)
  }
  const watchers = [
    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(settings().home), 'effort-guard/state/*/state.json')),
    vscode.workspace.createFileSystemWatcher('**/.effort-guard/state.json'),
  ]
  for (const w of watchers) {
    context.subscriptions.push(w, w.onDidChange(soon), w.onDidCreate(soon))
  }
  // A window in the background is refreshed less often; focus brings it up to date.
  context.subscriptions.push(vscode.window.onDidChangeWindowState(e => e.focused && refresh()))

  refresh()
  offerInstall()
  timer = setInterval(() => {
    if (vscode.window.state.focused || panel?.visible) refresh()
  }, 2000)
  const slow = setInterval(refresh, 15000)
  context.subscriptions.push({ dispose: () => (clearInterval(timer), clearInterval(slow), clearTimeout(pending)) })
}

function deactivate() {
  clearInterval(timer)
}

module.exports = { activate, deactivate }
