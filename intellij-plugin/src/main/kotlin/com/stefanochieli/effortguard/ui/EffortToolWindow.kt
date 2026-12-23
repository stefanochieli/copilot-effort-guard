package com.stefanochieli.effortguard.ui

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.service
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.text.StringUtil
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.content.ContentFactory
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import com.stefanochieli.effortguard.core.AgentStats
import com.stefanochieli.effortguard.core.ChannelStats
import com.stefanochieli.effortguard.core.DayCount
import com.stefanochieli.effortguard.core.EffortCore
import com.stefanochieli.effortguard.core.EffortView
import com.stefanochieli.effortguard.core.Insights
import com.stefanochieli.effortguard.core.Level
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.RenderingHints
import javax.swing.BorderFactory
import javax.swing.BoxLayout
import javax.swing.JButton
import javax.swing.JCheckBox
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.JTextArea

class EffortToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = EffortPanel(project)
        val content = ContentFactory.getInstance().createContent(JBScrollPane(panel), "", false)
        content.setDisposer(panel)
        toolWindow.contentManager.addContent(content)
    }
}

private fun hex(h: String): Color = Color.decode(h)

/** A row of equal rounded segments; the first `filled` ones use `color`. */
private class SegmentBar : JComponent() {
    var segments = 3
    var filled = 0
    var color: Color = Color.GRAY

    init {
        alignmentX = LEFT_ALIGNMENT
        preferredSize = Dimension(JBUI.scale(240), JBUI.scale(14))
        minimumSize = Dimension(JBUI.scale(60), JBUI.scale(14))
        maximumSize = Dimension(Int.MAX_VALUE, JBUI.scale(14))
    }

    override fun paintComponent(g: Graphics) {
        val g2 = g.create() as Graphics2D
        g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val gap = JBUI.scale(4)
        val n = segments.coerceAtLeast(1)
        val w = (width - gap * (n - 1)) / n
        for (i in 0 until n) {
            val x = i * (w + gap)
            g2.color = if (i < filled) color else JBColor.border()
            g2.fillRoundRect(x, 0, w, height, JBUI.scale(4), JBUI.scale(4))
        }
        g2.dispose()
    }
}

/** A thin progress bar: the run of clean turns towards the "task looks easy" threshold. */
private class CalmBar : JComponent() {
    var fraction = 0.0
    var color: Color = Color.GRAY

    init {
        alignmentX = LEFT_ALIGNMENT
        preferredSize = Dimension(JBUI.scale(240), JBUI.scale(6))
        maximumSize = Dimension(Int.MAX_VALUE, JBUI.scale(6))
    }

    override fun paintComponent(g: Graphics) {
        val g2 = g.create() as Graphics2D
        g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        g2.color = JBColor.border()
        g2.fillRoundRect(0, 0, width, height, height, height)
        g2.color = color
        g2.fillRoundRect(0, 0, (width * fraction.coerceIn(0.0, 1.0)).toInt(), height, height, height)
        g2.dispose()
    }
}

/** The last turns, one small square each: green clean, red struggling, outlined if paused. */
private class Timeline : JComponent() {
    var turns: List<Boolean> = emptyList()
    var pauses: List<Double> = emptyList()

    init {
        toolTipText = ""
        alignmentX = LEFT_ALIGNMENT
        preferredSize = Dimension(JBUI.scale(240), JBUI.scale(22))
        maximumSize = Dimension(Int.MAX_VALUE, JBUI.scale(22))
    }

    override fun getToolTipText(event: java.awt.event.MouseEvent): String? {
        val cell = JBUI.scale(10) + JBUI.scale(3)
        val perRow = maxOf(1, (width + JBUI.scale(3)) / cell)
        val column = event.x / cell
        if (column >= perRow) return null
        val pause = pauses.getOrNull(event.y / cell * perRow + column) ?: return null
        return if (pause > 0) "Pause or PC asleep: ${Insights.minutesText(pause)} without activity inside this turn" else null
    }

    override fun paintComponent(g: Graphics) {
        val g2 = g.create() as Graphics2D
        val size = JBUI.scale(10)
        val gap = JBUI.scale(3)
        val perRow = maxOf(1, (width + gap) / (size + gap))
        turns.forEachIndexed { i, struggled ->
            val x = (i % perRow) * (size + gap)
            val y = (i / perRow) * (size + gap)
            g2.color = hex(if (struggled) Level.WARN.hex else Level.OK.hex)
            g2.fillRoundRect(x, y, size, size, 3, 3)
            if ((pauses.getOrNull(i) ?: 0.0) > 0) {
                g2.color = UIUtil.getLabelForeground()
                g2.drawRoundRect(x, y, size, size, 3, 3)
            }
        }
        g2.dispose()
    }

    fun heightFor(width: Int): Int {
        val size = JBUI.scale(10)
        val gap = JBUI.scale(3)
        val perRow = maxOf(1, (width + gap) / (size + gap))
        val rows = maxOf(1, (turns.size + perRow - 1) / perRow)
        return rows * (size + gap)
    }
}

/** Turns per day (last 14 days): struggling turns in red on top of the clean ones. */
private class HistoryChart : JComponent() {
    var days: List<DayCount> = emptyList()

    init {
        alignmentX = LEFT_ALIGNMENT
        preferredSize = Dimension(JBUI.scale(240), JBUI.scale(48))
        maximumSize = Dimension(Int.MAX_VALUE, JBUI.scale(48))
    }

    override fun getToolTipText(event: java.awt.event.MouseEvent): String? {
        if (days.isEmpty()) return null
        val i = (event.x * days.size / maxOf(width, 1)).coerceIn(0, days.size - 1)
        val d = days[i]
        return "${d.day}: ${d.turns} turns, ${d.struggling} struggling"
    }

    override fun paintComponent(g: Graphics) {
        if (days.isEmpty()) return
        val g2 = g.create() as Graphics2D
        g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val max = maxOf(1, days.maxOf { it.turns })
        val gap = JBUI.scale(3)
        val w = maxOf(2, (width - gap * (days.size - 1)) / days.size)
        days.forEachIndexed { i, d ->
            val x = i * (w + gap)
            val total = height * d.turns / max
            val bad = height * d.struggling / max
            g2.color = if (d.turns == 0) JBColor.border() else hex(Level.OK.hex)
            g2.fillRoundRect(x, height - maxOf(total, 1), w, maxOf(total, 1), 3, 3)
            if (bad > 0) {
                g2.color = hex(Level.WARN.hex)
                g2.fillRoundRect(x, height - bad, w, bad, 3, 3)
            }
        }
        g2.dispose()
    }
}

/** Turns, struggle rate, quality and main causes of each channel; empty when nothing is logged. */
private fun channelsHtml(channels: List<ChannelStats>): String {
    val rows = channels.filter { it.turns > 0 }.joinToString("") { c ->
        val why = c.reasons.joinToString(", ") { "${it.first} ${it.second}" }.ifEmpty { "-" }
        "<tr><td><b>${c.label}</b></td><td>${c.turns}</td><td>${c.rate}%</td><td>${c.quality.score?.let { "$it%" } ?: "-"}</td>" +
            "<td>${StringUtil.escapeXmlEntities(why)}</td></tr>"
    }
    if (rows.isEmpty()) return ""
    return "<html><table cellpadding='2'><tr><td></td><td>turns</td><td>struggling</td><td>quality</td><td>main causes</td></tr>$rows</table></html>"
}

/** Turns, struggle rate, quality and main causes of each agent; empty when no turn names one. */
private fun agentsHtml(agents: List<AgentStats>, withQueue: Boolean): String {
    if (agents.isEmpty()) return ""
    val rows = agents.joinToString("") { a ->
        val why = a.reasons.joinToString(", ") { "${it.first} ${it.second}" }.ifEmpty { "-" }
        "<tr><td><b>${StringUtil.escapeXmlEntities(a.agent)}</b></td><td>${a.turns}</td><td>${a.rate}%</td><td>${a.quality.score?.let { "$it%" } ?: "-"}</td>" +
            "<td>${StringUtil.escapeXmlEntities(why)}</td></tr>"
    }
    val note = if (withQueue) "This folder and its queue worktrees." else ""
    return "<html><table cellpadding='2'><tr><td></td><td>turns</td><td>struggling</td><td>quality</td><td>main causes</td></tr>$rows</table>$note</html>"
}

/** Content of the Effort Guard tool window; refreshed every time the monitor reads new state. */
class EffortPanel(project: Project) : JPanel(BorderLayout()), Disposable {
    private val monitor = project.service<EffortMonitor>()

    private val levelLabel = JBLabel()
    private val badgeLabel = JBLabel()
    private val countLabel = JBLabel()
    private val bar = SegmentBar()
    private val calmTitle = JBLabel()
    private val calmBar = CalmBar()
    private val timeline = Timeline()
    private val hintArea = JTextArea()
    private val sessionsArea = JTextArea()
    private val metaArea = JTextArea()
    private val resetButton = JButton("Reset after changing model / thinking")
    private val thresholdsButton = JButton("Thresholds…")
    private val captureButton = JButton("Capture payloads")
    private val payloadsButton = JButton("Copy payload summary")
    private val qualityLabel = JBLabel()
    private val qualityDetail = JBLabel()
    private val voteUp = JButton("\uD83D\uDC4D Good result")
    private val voteDown = JButton("\uD83D\uDC4E Bad result")
    private val historyTitle = JBLabel()
    private val history = HistoryChart()
    private val reasonsArea = JTextArea()
    private val pausesArea = JTextArea()
    private val channelsTitle = JBLabel()
    private val channelsLabel = JBLabel()
    private val channelCharts = JPanel()
    private val agentsTitle = JBLabel()
    private val agentsLabel = JBLabel()
    private val charts = HashMap<String, Pair<JBLabel, HistoryChart>>()
    private val exportButton = JButton("Export CSV…")
    private val installButton = JButton()
    private val autoUpdateBox = JCheckBox("Update the hooks automatically")

    private val listener = Runnable {
        ApplicationManager.getApplication().invokeLater { render(monitor.view) }
    }

    init {
        border = JBUI.Borders.empty(10, 12)
        val column = JPanel()
        column.layout = BoxLayout(column, BoxLayout.Y_AXIS)
        column.isOpaque = false

        val header = JPanel(FlowLayout(FlowLayout.LEFT, JBUI.scale(8), 0))
        header.isOpaque = false
        header.alignmentX = LEFT_ALIGNMENT
        levelLabel.font = levelLabel.font.deriveFont(java.awt.Font.BOLD, levelLabel.font.size2D + 4f)
        badgeLabel.isOpaque = true
        badgeLabel.border = BorderFactory.createEmptyBorder(1, 8, 1, 8)
        badgeLabel.foreground = Color(0x0d1117)
        countLabel.foreground = UIUtil.getContextHelpForeground()
        header.add(levelLabel)
        header.add(badgeLabel)
        header.add(countLabel)

        for (area in listOf(hintArea, sessionsArea, metaArea, reasonsArea, pausesArea)) {
            area.isEditable = false
            area.isOpaque = false
            area.lineWrap = true
            area.wrapStyleWord = true
            area.alignmentX = LEFT_ALIGNMENT
        }
        hintArea.border = BorderFactory.createCompoundBorder(
            BorderFactory.createMatteBorder(0, 3, 0, 0, JBColor.border()),
            JBUI.Borders.empty(6, 8),
        )
        metaArea.foreground = UIUtil.getContextHelpForeground()
        resetButton.alignmentX = LEFT_ALIGNMENT
        resetButton.toolTipText = "Use it after changing the model or the thinking effort: streaks start again from zero."
        resetButton.addActionListener { monitor.resetEvaluation() }
        thresholdsButton.alignmentX = LEFT_ALIGNMENT
        thresholdsButton.toolTipText = "Writes .effort-guard.json in the project: the hooks use it from the next Copilot event."
        thresholdsButton.addActionListener { monitor.setThresholds() }
        history.toolTipText = ""
        voteUp.toolTipText = "The last turn gave a good result (click again to remove the vote)"
        voteDown.toolTipText = "The last turn gave a bad result (click again to remove the vote)"
        voteUp.addActionListener { monitor.vote("up") }
        voteDown.addActionListener { monitor.vote("down") }
        qualityLabel.font = qualityLabel.font.deriveFont(java.awt.Font.BOLD, qualityLabel.font.size2D + 1f)
        qualityLabel.alignmentX = LEFT_ALIGNMENT
        qualityDetail.alignmentX = LEFT_ALIGNMENT
        qualityDetail.foreground = UIUtil.getContextHelpForeground()
        reasonsArea.foreground = UIUtil.getContextHelpForeground()

        fun title(text: String) = JBLabel(text).apply {
            foreground = UIUtil.getContextHelpForeground()
            font = font.deriveFont(font.size2D - 1f)
            alignmentX = LEFT_ALIGNMENT
            border = JBUI.Borders.emptyTop(12)
        }
        header.maximumSize = Dimension(Int.MAX_VALUE, header.preferredSize.height)
        calmTitle.alignmentX = LEFT_ALIGNMENT

        column.add(header)
        column.add(JPanel().apply { isOpaque = false; preferredSize = Dimension(0, JBUI.scale(8)); maximumSize = preferredSize })
        column.add(bar)
        column.add(title("GREEN CODE TURNS"))
        column.add(calmTitle)
        column.add(calmBar)
        column.add(title("RESULT QUALITY"))
        column.add(qualityLabel)
        column.add(qualityDetail)
        val votes = JPanel(FlowLayout(FlowLayout.LEFT, 0, JBUI.scale(4))).apply {
            isOpaque = false
            alignmentX = LEFT_ALIGNMENT
            add(voteUp)
            add(voteDown)
        }
        votes.maximumSize = Dimension(Int.MAX_VALUE, votes.preferredSize.height)
        column.add(votes)
        column.add(title("LAST TURNS"))
        column.add(timeline)
        pausesArea.foreground = UIUtil.getContextHelpForeground()
        column.add(pausesArea)
        column.add(JPanel().apply { isOpaque = false; preferredSize = Dimension(0, JBUI.scale(8)); maximumSize = preferredSize })
        column.add(hintArea)
        column.add(title("LAST 14 DAYS"))
        column.add(history)
        historyTitle.alignmentX = LEFT_ALIGNMENT
        historyTitle.foreground = UIUtil.getContextHelpForeground()
        column.add(historyTitle)
        column.add(reasonsArea)
        channelsTitle.text = "BY CHANNEL"
        channelsTitle.foreground = UIUtil.getContextHelpForeground()
        channelsTitle.font = channelsTitle.font.deriveFont(channelsTitle.font.size2D - 1f)
        channelsTitle.alignmentX = LEFT_ALIGNMENT
        channelsTitle.border = JBUI.Borders.emptyTop(12)
        channelsLabel.alignmentX = LEFT_ALIGNMENT
        column.add(channelsTitle)
        column.add(channelsLabel)
        channelCharts.layout = BoxLayout(channelCharts, BoxLayout.Y_AXIS)
        channelCharts.isOpaque = false
        channelCharts.alignmentX = LEFT_ALIGNMENT
        column.add(channelCharts)
        agentsTitle.text = "BY AGENT"
        agentsTitle.foreground = UIUtil.getContextHelpForeground()
        agentsTitle.font = agentsTitle.font.deriveFont(agentsTitle.font.size2D - 1f)
        agentsTitle.alignmentX = LEFT_ALIGNMENT
        agentsTitle.border = JBUI.Borders.emptyTop(12)
        agentsLabel.alignmentX = LEFT_ALIGNMENT
        column.add(agentsTitle)
        column.add(agentsLabel)
        column.add(title("CHAT, CLI AND SESSIONS"))
        column.add(sessionsArea)
        column.add(resetButton)
        column.add(thresholdsButton)
        captureButton.alignmentX = LEFT_ALIGNMENT
        captureButton.toolTipText = "Saves the raw hook payloads (secrets masked) so the field names Copilot really sends can be checked."
        captureButton.addActionListener { monitor.toggleCapture() }
        payloadsButton.alignmentX = LEFT_ALIGNMENT
        payloadsButton.toolTipText = "Copies the shape of the captured payloads (field names and types, no values) to the clipboard."
        payloadsButton.addActionListener { monitor.copyPayloadSummary() }
        column.add(captureButton)
        column.add(payloadsButton)
        exportButton.alignmentX = LEFT_ALIGNMENT
        exportButton.toolTipText = "One row per logged turn of every project: no commands, no tool output."
        exportButton.addActionListener { monitor.exportCsv() }
        installButton.alignmentX = LEFT_ALIGNMENT
        installButton.toolTipText = "Installs the hooks bundled in the plugin in your Copilot folder (needs Node.js 20 or later)."
        installButton.addActionListener { monitor.installHooks() }
        autoUpdateBox.alignmentX = LEFT_ALIGNMENT
        autoUpdateBox.isOpaque = false
        autoUpdateBox.addActionListener { monitor.autoUpdateHooks = autoUpdateBox.isSelected }
        column.add(exportButton)
        column.add(installButton)
        column.add(autoUpdateBox)
        column.add(JPanel().apply { isOpaque = false; preferredSize = Dimension(0, JBUI.scale(8)); maximumSize = preferredSize })
        column.add(metaArea)
        add(column, BorderLayout.NORTH)

        monitor.addListener(listener)
        monitor.start()
        render(monitor.view)
    }

    private fun render(view: EffortView) {
        val color = hex(view.level.hex)
        levelLabel.text = view.level.label
        levelLabel.foreground = color
        val action = view.action
        badgeLabel.isVisible = action != null
        if (action != null) {
            badgeLabel.text = action.badge + (view.kind?.let { " · $it" } ?: "")
            badgeLabel.background = color
        }
        countLabel.text = "${view.streak}/${view.threshold} struggling turns in a row"
        bar.segments = view.segments
        bar.filled = view.filled
        bar.color = color
        calmTitle.text = "${view.calm}/${view.calmThreshold} turns with code changes and green tests"
        calmBar.fraction = view.calm.toDouble() / view.calmThreshold.coerceAtLeast(1)
        calmBar.color = hex(Level.CALM.hex)
        timeline.turns = view.timeline
        timeline.pauses = view.pauses
        pausesArea.isVisible = view.pausedTurns.isNotEmpty()
        pausesArea.text = "Pauses inside turns (not the agent's work):\n" + view.pausedTurns.joinToString("\n") { p ->
            val who = listOfNotNull(p.kind, p.agent, p.session).joinToString(" · ")
            val ended = Insights.whenText(p.ts)
            "pause ${Insights.minutesText(p.minutes)}" + (if (who.isEmpty()) "" else " · $who") + (if (ended.isEmpty()) "" else ", turn ended $ended")
        }
        val channels = channelsHtml(view.channels)
        channelsTitle.isVisible = channels.isNotEmpty()
        channelsLabel.isVisible = channels.isNotEmpty()
        channelsLabel.text = channels
        renderChannelCharts(view.channels)
        val agents = agentsHtml(view.agents, view.agentsWithQueue)
        agentsTitle.isVisible = agents.isNotEmpty()
        agentsLabel.isVisible = agents.isNotEmpty()
        agentsLabel.text = agents
        val timelineHeight = maxOf(JBUI.scale(22), timeline.heightFor(maxOf(width - JBUI.scale(24), 100)))
        timeline.preferredSize = Dimension(timeline.preferredSize.width, timelineHeight)
        timeline.maximumSize = Dimension(Int.MAX_VALUE, timelineHeight)
        hintArea.isVisible = view.hint != null
        hintArea.text = view.hint.orEmpty()
        hintArea.border = BorderFactory.createCompoundBorder(
            BorderFactory.createMatteBorder(0, 3, 0, 0, color),
            JBUI.Borders.empty(6, 8),
        )
        val q = view.quality
        val qColor = when (q.level) {
            "good" -> Level.OK.hex
            "fair" -> Level.WATCH.hex
            "poor" -> Level.WARN.hex
            else -> Level.IDLE.hex
        }
        val qLabel = mapOf("good" to "Good", "fair" to "Mixed", "poor" to "Poor")[q.level] ?: "No signal yet"
        qualityLabel.text = qLabel + (q.score?.let { " $it%" } ?: "")
        qualityLabel.foreground = hex(qColor)
        val c = q.counts
        val parts = listOfNotNull(
            c["green"]?.takeIf { it > 0 }?.let { "$it green tests" },
            c["red"]?.takeIf { it > 0 }?.let { "$it red tests" },
            c["rework"]?.takeIf { it > 0 }?.let { "$it asked to redo" },
            c["reedits"]?.takeIf { it > 0 }?.let { "$it re-edited files" },
            c["up"]?.takeIf { it > 0 }?.let { "$it \uD83D\uDC4D" },
            c["down"]?.takeIf { it > 0 }?.let { "$it \uD83D\uDC4E" },
        )
        qualityDetail.text = if (q.rated == 0) "From tests, follow-up prompts, re-edits and votes" else "Last ${q.rated} rated turns: " + parts.joinToString(" · ")
        val canVote = view.timeline.isNotEmpty()
        voteUp.isEnabled = canVote
        voteDown.isEnabled = canVote
        voteUp.isSelected = view.lastVote == "up"
        voteDown.isSelected = view.lastVote == "down"
        voteUp.font = voteUp.font.deriveFont(if (view.lastVote == "up") java.awt.Font.BOLD else java.awt.Font.PLAIN)
        voteDown.font = voteDown.font.deriveFont(if (view.lastVote == "down") java.awt.Font.BOLD else java.awt.Font.PLAIN)
        history.days = view.history
        val total = view.history.sumOf { it.turns }
        historyTitle.text = if (total == 0) "No turns in the last 14 days" else "$total turns, ${view.history.sumOf { it.struggling }} struggling (red)"
        reasonsArea.isVisible = view.reasons.isNotEmpty()
        reasonsArea.text = "Why it struggled: " + view.reasons.joinToString(", ") { "${it.first} ${it.second}" }
        thresholdsButton.text = "Thresholds (${view.threshold} / ${view.calmThreshold})…"
        captureButton.text = monitor.captureUntil?.let { "Stop capturing payloads (off by itself ${Insights.whenText(it.toString())})" } ?: "Capture payloads"
        val sessions = view.sessions.mapIndexed { i, s ->
            "${s.kind ?: s.source} / ${s.id}${if (i == 0) " (latest)" else ""}  ${EffortCore.ageText(s.last)}"
        }
        val lanes = view.lanes.map {
            "${it.label}: ${it.streak}/${view.threshold} in a row${if (it.struggling) ", turn struggling" else ""}, last hook ${EffortCore.ageText(it.last)}${if (it.viaQueue) " (queue)" else ""}"
        }
        val queue = view.queue.map {
            "${it.session.kind ?: it.session.source} / ${it.session.id}  queue · ${it.name}  ${EffortCore.ageText(it.session.last)}"
        }
        val all = sessions + queue
        sessionsArea.text = (lanes + listOf("").filter { lanes.isNotEmpty() } + all).ifEmpty { listOf("-") }.joinToString("\n") +
            (if (queue.isEmpty()) "" else "\nQueue sessions run in their own worktree and keep their own streaks.") +
            if (sessions.isEmpty()) "" else "\nAgent, Chat, CLI and App have separate streaks in each folder; sessions of the same kind share theirs."
        val status = monitor.hooks
        installButton.text = when {
            status == null || !status.installed -> "Install hooks"
            status.outdated -> "Update hooks (installed ones are older or different)"
            else -> "Reinstall hooks"
        }
        autoUpdateBox.isSelected = monitor.autoUpdateHooks
        val session = view.session?.let { "${it.source} / ${it.id}" } ?: "-"
        metaArea.text = "Session: $session\nFolder: ${view.cwd ?: "-"}\nLast activity: ${EffortCore.ageText(view.updated)}"
        revalidate()
        repaint()
    }

    // One small history per channel with turns in the last 14 days, kept and reused.
    private fun renderChannelCharts(channels: List<ChannelStats>) {
        for (c in channels.filter { it.kind != "unknown" }) {
            val (label, chart) = charts.getOrPut(c.kind) {
                val label = JBLabel(c.label).apply {
                    foreground = UIUtil.getContextHelpForeground()
                    alignmentX = LEFT_ALIGNMENT
                }
                val chart = HistoryChart().apply { toolTipText = "" }
                channelCharts.add(label)
                channelCharts.add(chart)
                label to chart
            }
            val visible = c.history.any { it.turns > 0 }
            label.isVisible = visible
            chart.isVisible = visible
            chart.days = c.history
        }
    }

    override fun dispose() {
        monitor.removeListener(listener)
    }
}
