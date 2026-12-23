package com.stefanochieli.effortguard.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

// The log seen by channel, the pauses inside turns and the CSV export (same rules as lib.js).

/** Turns of one channel, so the model for Chat and the one for the CLI are chosen on their own numbers. */
data class ChannelStats(
    val kind: String,
    val label: String,
    val turns: Int,
    val struggling: Int,
    val rate: Int?,
    val quality: Quality,
    val reasons: List<Pair<String, Int>>,
    val history: List<DayCount>,
)

/** Turns of one agent (column `agent` of the CSV), so its model is chosen on its own numbers. */
data class AgentStats(
    val agent: String,
    val turns: Int,
    val struggling: Int,
    val rate: Int,
    val quality: Quality,
    val reasons: List<Pair<String, Int>>,
)

/** A turn with a pause (or a sleeping PC) inside: its duration is not the agent's work. */
data class PausedTurn(val ts: String?, val kind: String?, val session: String?, val agent: String?, val minutes: Double)

object Insights {
    private val LANE_LABEL = mapOf("agent" to "Agent", "chat" to "Chat", "cli" to "CLI", "app" to "App")

    /** Turns logged before the channels existed carry no kind and go to `unknown`. */
    fun byChannel(entries: List<LogEntry>, zone: ZoneId = ZoneId.systemDefault(), now: Instant = Instant.now()): List<ChannelStats> {
        val groups = entries.groupBy { if (it.kind in LANE_LABEL) it.kind!! else "unknown" }
        return (LANE_LABEL.keys + "unknown").map { kind ->
            val own = groups[kind].orEmpty()
            val bad = own.count { it.struggled }
            ChannelStats(
                kind, LANE_LABEL[kind] ?: "Before the split", own.size, bad,
                if (own.isEmpty()) null else Math.round(bad * 100.0 / own.size).toInt(),
                EffortCore.qualitySummary(own), EffortCore.reasonCounts(own).take(2),
                EffortCore.dailyHistory(own, now = now, zone = zone),
            )
        }
    }

    /** Turns without an agent are left out; most turns first. */
    fun byAgent(entries: List<LogEntry>): List<AgentStats> =
        entries.filter { !it.agent.isNullOrEmpty() }.groupBy { it.agent!! }.map { (agent, own) ->
            val bad = own.count { it.struggled }
            AgentStats(agent, own.size, bad, Math.round(bad * 100.0 / own.size).toInt(), EffortCore.qualitySummary(own), EffortCore.reasonCounts(own).take(2))
        }.sortedWith(compareByDescending<AgentStats> { it.turns }.thenBy { it.agent })

    /** The paused turns among the last `last`, newest first. */
    fun pausedTurns(entries: List<LogEntry>, last: Int = 24): List<PausedTurn> =
        entries.takeLast(last).filter { it.pause > 0 }.asReversed()
            .map { PausedTurn(it.ts, LANE_LABEL[it.kind], it.session, it.agent, it.pause) }

    /** 149 -> "2h29m", 45 -> "45 min". */
    fun minutesText(minutes: Double): String {
        val m = Math.round(minutes)
        return if (m < 60) "$m min" else "${m / 60}h${(m % 60).toString().padStart(2, '0')}m"
    }

    /** "09/12 15:30" in the local time zone, empty when unreadable. */
    fun whenText(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String = try {
        DateTimeFormatter.ofPattern("dd/MM HH:mm").format(Instant.parse(iso!!).atZone(zone))
    } catch (_: Exception) {
        ""
    }

    private val COLUMNS = listOf(
        "project", "timestamp", "struggled", "reason", "streak", "tests", "rework", "reedits", "vote", "quality", "kind",
        "session", "agent", "episode", "cleared", "pause_min", "group", "plan", "missing_reads", "files", "denied", "gap_min",
    )

    /** A JSON value as the VS Code export writes it: 3.0 is "3", a missing value is empty. */
    private fun text(v: Any?): String = when (v) {
        null -> ""
        is Double -> if (v == Math.rint(v) && Math.abs(v) < 1e15) v.toLong().toString() else v.toString()
        else -> v.toString()
    }

    private fun cell(s: String): String =
        if (s.any { it == '"' || it == ',' || it == '\n' || it == '\r' }) "\"${s.replace("\"", "\"\"")}\"" else s

    /** One row per logged turn of every project: no commands, no tool output. Same columns as VS Code. */
    fun toCsv(projects: List<Project>): String {
        val rows = ArrayList<List<String>>()
        rows.add(COLUMNS)
        for (p in projects) {
            val cwd = p.state.cwd ?: p.dir.toString()
            val group = Queue.projectGroup(cwd)
            for (e in p.state.entries) {
                val r = e.raw
                rows.add(
                    listOf(
                        cwd, e.ts.orEmpty(), e.struggled.toString(), e.reason.orEmpty(), text(r["streak"]), e.tests.orEmpty(),
                        if (e.rework) "true" else "", text(r["reedits"]), e.vote.orEmpty(), text(EffortCore.qualityOf(e)),
                        LANE_LABEL[e.kind].orEmpty(), text(r["session"]), text(r["agent"]), text(r["episode"]), text(r["cleared"]),
                        text(r["pause"]), group, text(r["plan"]), text(r["missingReads"]), text(r["files"]), text(r["denied"]), text(r["gapMin"]),
                    ),
                )
            }
        }
        return rows.joinToString("\n") { row -> row.joinToString(",") { cell(it) } } + "\n"
    }
}
