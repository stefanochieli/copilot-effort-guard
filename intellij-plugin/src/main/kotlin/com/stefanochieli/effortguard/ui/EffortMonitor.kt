package com.stefanochieli.effortguard.ui

import com.intellij.ide.util.PropertiesComponent
import com.intellij.notification.Notification
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.thisLogger
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.util.EnvironmentUtil
import com.intellij.util.concurrency.AppExecutorUtil
import com.stefanochieli.effortguard.core.EffortCore
import com.stefanochieli.effortguard.core.EffortState
import com.stefanochieli.effortguard.core.EffortView
import com.stefanochieli.effortguard.core.Hooks
import com.stefanochieli.effortguard.core.HooksStatus
import com.stefanochieli.effortguard.core.Insights
import com.stefanochieli.effortguard.core.Notice
import com.stefanochieli.effortguard.core.Queue
import com.stefanochieli.effortguard.core.Worktree
import java.awt.datatransfer.StringSelection
import java.nio.file.Files
import java.nio.file.Path
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

private const val AUTO_UPDATE_KEY = "effortGuard.autoUpdateHooks"
private const val OFFER_DISMISSED_KEY = "effortGuard.installOfferDismissed"

/** One installer at a time, whatever the number of open projects. */
private val installing = AtomicBoolean(false)

/**
 * Polls the state written by the hooks every 2 seconds for the folder of this project,
 * keeps the current view for the status bar and the tool window, and shows the notifications.
 */
@Service(Service.Level.PROJECT)
class EffortMonitor(private val project: Project) : Disposable {
    @Volatile
    var view: EffortView = EffortCore.computeView(null)
        private set

    /** True while the hooks save every payload (flag file next to the hooks). */
    @Volatile
    var capture: Boolean = false
        private set

    /** When the running capture switches itself off; null when it is off. */
    @Volatile
    var captureUntil: Instant? = null
        private set

    /** State of the installed hooks, checked once a minute; null before the first check. */
    @Volatile
    var hooks: HooksStatus? = null
        private set

    var autoUpdateHooks: Boolean
        get() = PropertiesComponent.getInstance().getBoolean(AUTO_UPDATE_KEY, true)
        set(value) = PropertiesComponent.getInstance().setValue(AUTO_UPDATE_KEY, value, true)

    private var worktrees: List<Worktree> = emptyList()
    @Volatile
    private var slowCheckAt = 0L
    private var offered = false

    @Volatile
    private var currentDir: Path? = null
    private var previous: EffortState? = null
    private var previousDir: Path? = null
    private var task: ScheduledFuture<*>? = null
    private val listeners = CopyOnWriteArrayList<Runnable>()

    @Synchronized
    fun start() {
        if (task != null) return
        task = AppExecutorUtil.getAppScheduledExecutorService()
            .scheduleWithFixedDelay({ refresh() }, 0, 2, TimeUnit.SECONDS)
    }

    fun addListener(listener: Runnable) {
        listeners.add(listener)
    }

    fun removeListener(listener: Runnable) {
        listeners.remove(listener)
    }

    fun refresh() {
        try {
            val folders = listOfNotNull(project.basePath)
            val projects = EffortCore.readProjects(EffortCore.copilotHome(), folders)
            val found = EffortCore.findState(projects, folders)
            slowChecks(folders)
            val state = found?.state
            currentDir = found?.dir
            captureUntil = EffortCore.captureExpiry(EffortCore.copilotHome())
            capture = captureUntil != null
            val own = Queue.withActivity(EffortCore.computeView(state, found?.raw), projects, worktrees)
            view = Queue.withAgents(own, found, projects, worktrees)
                .copy(queue = Queue.sessions(projects, worktrees))
            // Compared with the previous state of the same folder only: the first look at a
            // project (IDE just opened) is not news.
            if (previous != null && previousDir == found?.dir) notify(EffortCore.shouldNotify(previous, state))
            previous = state
            previousDir = found?.dir
            listeners.forEach { it.run() }
        } catch (e: Exception) {
            thisLogger().warn("Effort Guard refresh failed", e)
        }
    }

    // Queue worktrees and installed hooks: looking them up reads files, once a minute is enough.
    @Synchronized
    private fun slowChecks(folders: List<String>) {
        val now = System.currentTimeMillis()
        if (hooks != null && now - slowCheckAt < 60_000) return
        slowCheckAt = now
        worktrees = folders.flatMap { Queue.worktrees(it) }
        hooks = Hooks.status(EffortCore.copilotHome(), folders)
        if (!offered) {
            offered = true
            offerInstall()
        }
    }

    // Updates an older per-user copy by itself; otherwise offers once to install, or to
    // update a copy that differs from the bundled one (same behaviour as VS Code).
    private fun offerInstall() {
        val status = hooks ?: return
        if (status.autoUpdate && autoUpdateHooks) {
            installHooks(auto = true)
            return
        }
        if (PropertiesComponent.getInstance().getBoolean(OFFER_DISMISSED_KEY, false)) return
        val (message, label) = when {
            !status.installed -> "The Copilot hooks are not installed, so the bar has no data. Install them now?" to "Install hooks"
            status.outdated -> "The installed hooks differ from the ones in this plugin. Update them?" to "Update hooks"
            else -> return
        }
        val notification = notification(message, NotificationType.INFORMATION)
        notification.addAction(NotificationAction.createSimpleExpiring(label) { installHooks() })
        notification.addAction(NotificationAction.createSimpleExpiring("Don't ask again") { PropertiesComponent.getInstance().setValue(OFFER_DISMISSED_KEY, true) })
        notification.notify(project)
    }

    /**
     * Installs or updates the per-user hooks with the installer bundled in the plugin (needs
     * Node.js 20+). `auto`: an update nobody asked for, so a restart is mentioned only when the
     * hook config itself changes.
     */
    fun installHooks(auto: Boolean = false) {
        if (!installing.compareAndSet(false, true)) return
        AppExecutorUtil.getAppExecutorService().execute {
            try {
                val result = Hooks.install(EffortCore.copilotHome(), EnvironmentUtil.getEnvironmentMap())
                when {
                    !result.ok -> show("Hook install failed. ${result.output}", NotificationType.ERROR)
                    auto && !result.configChanged -> show("Hooks updated to ${Hooks.bundledVersion()}.", NotificationType.INFORMATION)
                    else -> show("Hooks installed. Restart the Copilot CLI (and the IDE, if Copilot runs inside it) so Copilot loads them.", NotificationType.INFORMATION)
                }
                slowCheckAt = 0
                refresh()
            } finally {
                installing.set(false)
            }
        }
    }

    /** Saves the history of every project as CSV (same columns as VS Code). Runs on the EDT. */
    fun exportCsv() {
        val folders = listOfNotNull(project.basePath)
        val projects = EffortCore.readProjects(EffortCore.copilotHome(), folders)
        if (projects.isEmpty()) {
            show("Nothing recorded yet.", NotificationType.INFORMATION)
            return
        }
        val dialog = FileChooserFactory.getInstance()
            .createSaveFileDialog(FileSaverDescriptor("Export Effort Guard History", "One row per logged turn", "csv"), project)
        val base = project.basePath?.let { LocalFileSystem.getInstance().findFileByPath(it) }
        val target = dialog.save(base, "effort-guard-history.csv")?.file ?: return
        try {
            Files.writeString(target.toPath(), Insights.toCsv(projects))
            show("History exported to ${target.path}", NotificationType.INFORMATION)
        } catch (e: Exception) {
            show("Could not export the history (${e.message}).", NotificationType.ERROR)
        }
    }

    /** Starts the evaluation again, after changing model or thinking effort. */
    fun resetEvaluation() {
        val dir = currentDir
        if (dir == null) {
            show("No data for this folder yet, nothing to reset.", NotificationType.INFORMATION)
            return
        }
        try {
            EffortCore.resetProject(dir)
            refresh()
            show("Evaluation restarted.", NotificationType.INFORMATION)
        } catch (e: Exception) {
            show("Reset failed (${e.message}).", NotificationType.ERROR)
        }
    }

    /** Switches the saving of raw hook payloads on or off (no restart needed). */
    fun toggleCapture() {
        try {
            val on = EffortCore.setCapture(EffortCore.copilotHome(), !EffortCore.captureOn(EffortCore.copilotHome()))
            refresh()
            show(
                if (on) "Payload capture is on. Use Copilot (Chat and CLI) for a few prompts with a tool each, then press Copy payload summary. It switches itself off after 24 hours."
                else "Payload capture is off.",
                NotificationType.INFORMATION,
            )
        } catch (e: Exception) {
            show("Could not change the capture (${e.message}).", NotificationType.ERROR)
        }
    }

    /** Copies the shape of the captured payloads (field names and types, no values) to the clipboard. */
    fun copyPayloadSummary() {
        val dir = currentDir
        if (dir == null) {
            show("No data for this folder yet. Switch the capture on and use Copilot here first.", NotificationType.INFORMATION)
            return
        }
        val cmd = EffortCore.payloadSummaryCommand(EffortCore.copilotHome(), dir)
        if (cmd == null) {
            show("No hook script found. Install the hooks first.", NotificationType.ERROR)
            return
        }
        AppExecutorUtil.getAppExecutorService().execute {
            try {
                val process = ProcessBuilder(cmd.first).redirectErrorStream(true).apply { environment().putAll(cmd.second) }.start()
                val text = process.inputStream.bufferedReader().readText().trim()
                process.waitFor(30, TimeUnit.SECONDS)
                ApplicationManager.getApplication().invokeLater {
                    CopyPasteManager.getInstance().setContents(StringSelection(text))
                    show(
                        if (text.contains("no payloads.jsonl")) "Nothing captured for this folder yet. Switch the capture on and use Copilot (Chat and CLI) first."
                        else "Payload summary copied to the clipboard (field names and types only, no values). Paste it in the chat.",
                        NotificationType.INFORMATION,
                    )
                }
            } catch (e: Exception) {
                show("Could not read the payloads (${e.message}). Node.js 20 or later must be in the PATH.", NotificationType.ERROR)
            }
        }
    }

    /** Marks the last closed turn as a good ("up") or bad ("down") result; the same vote again removes it. */
    fun vote(kind: String) {
        val dir = currentDir
        if (dir == null) {
            show("No turn recorded for this folder yet.", NotificationType.INFORMATION)
            return
        }
        try {
            EffortCore.voteLast(dir, kind)
            refresh()
        } catch (e: Exception) {
            show("Vote failed (${e.message}).", NotificationType.ERROR)
        }
    }

    /** Asks the two thresholds and writes them in .effort-guard.json, read by the hooks. Runs on the EDT. */
    fun setThresholds() {
        val base = project.basePath
        if (base == null) {
            show("Open a project folder first.", NotificationType.INFORMATION)
            return
        }
        val folder = java.nio.file.Paths.get(base)
        val current = EffortCore.readConfig(folder)
        fun ask(title: String, value: Int, min: Int, max: Int): Int? {
            val text = com.intellij.openapi.ui.Messages.showInputDialog(
                project, "$title ($min-$max)", "Effort Guard Thresholds", null, value.toString(),
                object : com.intellij.openapi.ui.InputValidator {
                    override fun checkInput(s: String?) = s?.trim()?.toIntOrNull()?.let { it in min..max } == true
                    override fun canClose(s: String?) = checkInput(s)
                },
            ) ?: return null
            return text.trim().toInt()
        }
        val threshold = ask("Struggling turns in a row before the warning", (current["threshold"] as? Number)?.toInt() ?: view.threshold, 1, 100) ?: return
        val calm = ask("Turns with code changes and green tests before suggesting a lighter model", (current["calmThreshold"] as? Number)?.toInt() ?: view.calmThreshold, 2, 1000) ?: return
        try {
            val file = EffortCore.writeConfig(folder, threshold, calm)
            show("Thresholds $threshold / $calm saved in ${file.fileName}; they apply from the next Copilot event.", NotificationType.INFORMATION)
        } catch (e: Exception) {
            show("Could not save the thresholds (${e.message}).", NotificationType.ERROR)
        }
    }

    private fun notify(notice: Notice?) {
        when (notice) {
            Notice.WARN -> show(view.messages.warn, NotificationType.WARNING)
            Notice.ESCALATE -> show(view.messages.escalate, NotificationType.WARNING)
            Notice.CALM -> show(view.messages.calm, NotificationType.INFORMATION)
            null -> Unit
        }
    }

    private fun notification(message: String, type: NotificationType): Notification =
        NotificationGroupManager.getInstance().getNotificationGroup("Effort Guard")
            .createNotification("Effort Guard: $message", type)

    private fun show(message: String, type: NotificationType) {
        notification(message, type).notify(project)
    }

    override fun dispose() {
        task?.cancel(false)
        listeners.clear()
    }
}
