package com.stefanochieli.effortguard.core

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.util.concurrent.ConcurrentHashMap
import java.time.Instant
import java.time.ZoneId

// Pure logic of the plugin (no IntelliJ imports, testable with plain JUnit).
// It mirrors vscode-extension/lib.js: both read the state.json files written by the
// copilot-effort-guard hooks in ~/.copilot/effort-guard/state/<hash>/state.json.

const val DEFAULT_THRESHOLD = 3
const val DEFAULT_CALM = 8

enum class Level(val label: String, val hex: String, val emoji: String) {
    IDLE("No data yet", "#8b949e", "⚪"),
    OK("All good", "#3fb950", "🟢"),
    CALM("Very smooth", "#58a6ff", "🔵"),
    WATCH("Some struggle", "#d29922", "🟡"),
    WARN("Struggling", "#f85149", "🔴"),
}

enum class Action(val badge: String, val id: String) {
    THINKING_UP("↑ Raise thinking", "thinking-up"),
    MODEL_UP("↑↑ Upgrade model", "model-up"),
    DOWN("↓ Downgrade", "down"),
}

enum class Notice { WARN, ESCALATE, CALM }

data class SessionInfo(val source: String?, val id: String?, val last: String?) {
    val kind: String? get() = sessionKind(source)
}

/** 'copilot@vscode' (Copilot session of the VS Code Chat panel, agent window) -> Agent, 'vscode-chat' (classic Chat) -> Chat, 'cli' and 'cli@vscode' -> CLI, 'copilot-app' (GitHub Copilot desktop app) -> App. */
fun sessionKind(source: String?): String? = when {
    source == null -> null
    source.startsWith("cli") -> "CLI"
    source == "copilot@vscode" -> "Agent"
    source == "vscode-chat" -> "Chat"
    source == "copilot-app" -> "App"
    source == "cloud" -> "Cloud"
    else -> null
}

/**
 * One lane of the folder state: Copilot Chat (VS Code agent) or Copilot CLI. Each lane has
 * its own open turn, streak and clean run (see src/effort-guard.mjs).
 */
data class LaneInfo(
    val kind: String,
    val label: String,
    val streak: Int,
    val calm: Int,
    val struggling: Boolean,
    val reason: String?,
    val last: String?,
    /** `last` comes from a queue worktree of this project. */
    val viaQueue: Boolean = false,
)

/** One closed turn of the log: when, whether it struggled, and why. */
data class LogEntry(
    val ts: String?,
    val struggled: Boolean,
    val reason: String?,
    val tests: String? = null,
    val rework: Boolean = false,
    val reedits: Int = 0,
    val vote: String? = null,
    val kind: String? = null,
    val session: String? = null,
    val agent: String? = null,
    /** Minutes of the longest pause inside the turn (0: none). */
    val pause: Double = 0.0,
    /** The whole entry, for the CSV export. */
    val raw: Map<String, Any?> = emptyMap(),
)

/** Result quality of the last rated turns (same rules as src/quality.mjs and lib.js). */
data class Quality(val score: Int?, val level: String, val rated: Int, val counts: Map<String, Int>)

/** Turns and struggling turns of one day (yyyy-MM-dd). */
data class DayCount(val day: String, val turns: Int, val struggling: Int)

data class EffortState(
    val cwd: String?,
    val streak: Int,
    val calm: Int,
    val threshold: Int?,
    val calmThreshold: Int?,
    val struggling: Boolean,
    val reason: String?,
    val log: List<Boolean>,
    val updated: String?,
    val session: SessionInfo?,
    val sessions: List<SessionInfo>,
    val entries: List<LogEntry> = emptyList(),
    val lanes: List<LaneInfo> = emptyList(),
    /** Label of the lane the main view follows (the one that needs attention most), if any. */
    val lane: String? = null,
)

data class Messages(val warn: String, val escalate: String, val calm: String)

data class EffortView(
    val level: Level,
    val text: String,
    val tooltip: String,
    val streak: Int,
    val threshold: Int,
    val calm: Int,
    val calmThreshold: Int,
    val segments: Int,
    val filled: Int,
    val timeline: List<Boolean>,
    val action: Action?,
    val hint: String?,
    val messages: Messages,
    val kind: String?,
    val session: SessionInfo?,
    val sessions: List<SessionInfo>,
    val cwd: String?,
    val updated: String?,
    val resetAt: String?,
    val history: List<DayCount> = emptyList(),
    val reasons: List<Pair<String, Int>> = emptyList(),
    val quality: Quality = EffortCore.qualitySummary(emptyList()),
    val lastVote: String? = null,
    val lanes: List<LaneInfo> = emptyList(),
    /** Pause minutes of each turn of the timeline (0: none). */
    val pauses: List<Double> = emptyList(),
    val pausedTurns: List<PausedTurn> = emptyList(),
    val channels: List<ChannelStats> = emptyList(),
    val agents: List<AgentStats> = emptyList(),
    /** `agents` counts the queue worktrees of the folder too. */
    val agentsWithQueue: Boolean = false,
    val queue: List<QueueSession> = emptyList(),
)

/** One state.json found on disk: its folder and the raw JSON (kept whole, so a reset loses nothing). */
class Project(val dir: Path, val raw: Map<String, Any?>) {
    val state: EffortState = EffortCore.toState(raw)
}

object EffortCore {
    private fun num(v: Any?): Int? = (v as? Number)?.toInt()

    private fun session(v: Any?): SessionInfo? {
        val m = v as? Map<*, *> ?: return null
        return SessionInfo(m["source"] as? String, m["id"]?.toString(), m["last"] as? String)
    }

    fun toState(raw: Map<String, Any?>): EffortState {
        val turn = raw["turn"] as? Map<*, *>
        val entries = (raw["log"] as? List<*>).orEmpty().map {
            val e = it as? Map<*, *>
            LogEntry(
                e?.get("ts") as? String, e?.get("struggled") == true, e?.get("reason") as? String,
                tests = e?.get("tests") as? String, rework = e?.get("rework") == true,
                reedits = num(e?.get("reedits")) ?: 0, vote = e?.get("vote") as? String,
                kind = e?.get("kind") as? String, session = e?.get("session") as? String, agent = e?.get("agent") as? String,
                pause = (e?.get("pause") as? Number)?.toDouble() ?: 0.0,
                raw = e?.entries?.associate { kv -> kv.key.toString() to kv.value }.orEmpty(),
            )
        }
        val log = entries.map { it.struggled }
        val lanesRaw = raw["lanes"] as? Map<*, *>
        val lanes = listOf("agent" to "Agent", "chat" to "Chat", "cli" to "CLI", "app" to "App").mapNotNull { (k, label) ->
            val l = lanesRaw?.get(k) as? Map<*, *> ?: return@mapNotNull null
            val t = l["turn"] as? Map<*, *>
            LaneInfo(k, label, num(l["streak"]) ?: 0, num(l["calm"]) ?: 0, t?.get("struggled") == true, t?.get("reason") as? String, l["last"] as? String)
        }
        val base = EffortState(
            cwd = raw["cwd"] as? String,
            streak = num(raw["streak"]) ?: 0,
            calm = num(raw["calm"]) ?: 0,
            threshold = num(raw["threshold"]),
            calmThreshold = num(raw["calmThreshold"]),
            struggling = turn?.get("struggled") == true,
            reason = turn?.get("reason") as? String,
            log = log,
            updated = raw["updated"] as? String,
            session = session(raw["session"]),
            sessions = (raw["sessions"] as? List<*>).orEmpty().mapNotNull { session(it) },
            entries = entries,
            lanes = lanes,
        )
        if (lanes.isEmpty()) return base
        // The main view follows the lane that needs attention most, then the most recent one.
        val primary = lanes.sortedWith(
            compareByDescending<LaneInfo> { rank(levelOf(base.copy(streak = it.streak, calm = it.calm, struggling = it.struggling, lanes = emptyList()))) }
                .thenByDescending { it.last ?: "" },
        ).first()
        return base.copy(streak = primary.streak, calm = primary.calm, struggling = primary.struggling, reason = primary.reason, lane = primary.label)
    }

    private fun rank(level: Level): Int = when (level) {
        Level.WARN -> 3
        Level.WATCH -> 2
        Level.CALM, Level.OK -> 1
        else -> 0
    }

    fun copilotHome(env: Map<String, String> = System.getenv(), userHome: String = System.getProperty("user.home")): Path {
        val fromEnv = env["COPILOT_HOME"]
        return if (!fromEnv.isNullOrBlank()) Paths.get(fromEnv) else Paths.get(userHome, ".copilot")
    }

    private class Cached(val modified: Long, val size: Long, val raw: Map<String, Any?>)

    /** Parsed state files by path, reused while their time stamp and size do not change. */
    private val cache = ConcurrentHashMap<Path, Cached>()

    /** Reads one state.json; a half-written file returns the last good copy. */
    fun readRaw(file: Path): Map<String, Any?>? {
        val modified: Long
        val size: Long
        try {
            modified = Files.getLastModifiedTime(file).toMillis()
            size = Files.size(file)
        } catch (_: Exception) {
            cache.remove(file)
            return null
        }
        val hit = cache[file]
        if (hit != null && hit.modified == modified && hit.size == size) return hit.raw
        return try {
            val raw = Json.parseObject(Files.readString(file).removePrefix("\uFEFF"))
            cache[file] = Cached(modified, size, raw)
            raw
        } catch (_: Exception) {
            hit?.raw
        }
    }

    /**
     * Reads every <home>/effort-guard/state/<hash>/state.json (per-user install) and
     * <folder>/.effort-guard/state.json of the given project folders (per-repo install).
     * Unreadable files are skipped.
     */
    fun readProjects(home: Path, folders: List<String> = emptyList()): List<Project> {
        val dirs = ArrayList<Path>()
        val root = home.resolve("effort-guard").resolve("state")
        if (Files.isDirectory(root)) {
            try {
                Files.newDirectoryStream(root).use { ds -> ds.forEach { dirs.add(it) } }
            } catch (_: Exception) {
            }
        }
        folders.forEach { dirs.add(Paths.get(it).resolve(".effort-guard")) }
        return dirs.mapNotNull { dir ->
            val raw = readRaw(dir.resolve("state.json")) ?: return@mapNotNull null
            Project(dir, if (raw["cwd"] is String) raw else raw + ("cwd" to dir.parent.toString()))
        }
    }

    internal fun norm(p: String): String {
        val s = p.replace('\\', '/').trimEnd('/')
        val windows = Regex("^[a-zA-Z]:").containsMatchIn(s) || p.contains('\\')
        return if (windows) s.lowercase() else s
    }

    fun isInside(cwd: String, folder: String): Boolean {
        val c = norm(cwd)
        val f = norm(folder)
        return c == f || c.startsWith("$f/")
    }

    /** The most recently used project whose cwd is a workspace folder or one of its subfolders. */
    fun findState(projects: List<Project>, folders: List<String>): Project? =
        projects
            .filter { p -> p.state.cwd != null && folders.any { isInside(p.state.cwd!!, it) } }
            .maxByOrNull { it.state.updated ?: "" }

    /** Starts the evaluation again (after changing model or thinking effort); keeps the history. */
    // The open turn keeps who runs it (session, agent, plan, episode), so the row it becomes
    // still names its session; `ended`: with no new event the hooks log no row for it.
    private fun resetTurn(turn: Any?): Map<String, Any?> {
        val out = linkedMapOf<String, Any?>("struggled" to false, "reason" to null, "command" to null)
        val old = turn as? Map<*, *>
        for (k in listOf("session", "agent", "plan", "episode", "gapMin")) old?.get(k)?.let { out[k] = it }
        out["ended"] = true
        return out
    }

    fun resetRaw(raw: Map<String, Any?>, now: Instant = Instant.now()): Map<String, Any?> {
        val next = LinkedHashMap(raw)
        next["turn"] = resetTurn(raw["turn"])
        next["streak"] = 0
        next["calm"] = 0
        next["pendingWarning"] = null
        next["pendingRerun"] = null
        next["started"] = true
        next["resetAt"] = now.toString()
        val lanes = raw["lanes"] as? Map<*, *>
        if (lanes != null) {
            next["lanes"] = lanes.entries.associate { (k, v) ->
                val lane = LinkedHashMap<String, Any?>()
                (v as? Map<*, *>)?.forEach { (lk, lv) -> lane[lk.toString()] = lv }
                lane["turn"] = resetTurn((v as? Map<*, *>)?.get("turn"))
                lane["streak"] = 0
                lane["calm"] = 0
                lane["pendingWarning"] = null
                lane["pendingRerun"] = null
                lane["started"] = true
                k.toString() to lane
            }
        }
        return next
    }

    fun resetProject(dir: Path, now: Instant = Instant.now()) {
        val file = dir.resolve("state.json")
        // Temporary file + atomic rename under the hooks' lock: no half-written or lost update.
        withStateLock(file) { writeAtomic(file, resetRaw(Json.parseObject(Files.readString(file)), now)) }
    }

    fun levelOf(state: EffortState?, fallbackThreshold: Int = DEFAULT_THRESHOLD): Level {
        if (state == null) return Level.IDLE
        val threshold = state.threshold ?: fallbackThreshold
        val calmThreshold = state.calmThreshold ?: DEFAULT_CALM
        return when {
            state.streak >= threshold -> Level.WARN
            state.streak > 0 || state.struggling -> Level.WATCH
            state.calm >= calmThreshold -> Level.CALM
            else -> Level.OK
        }
    }

    /** One segment per allowed struggling turn (max 10), filled by the current streak. */
    fun textBar(streak: Int, threshold: Int): String {
        val segments = threshold.coerceIn(1, 10)
        val filled = streak.coerceAtMost(segments)
        return "▰".repeat(filled) + "▱".repeat(segments - filled)
    }

    fun adviceMessages(streak: Int, threshold: Int, calm: Int) = Messages(
        warn = "${maxOf(streak, threshold)} struggling turns in a row: raise the thinking / reasoning effort, the task may need more deliberation.",
        escalate = "${maxOf(streak, threshold * 2)} struggling turns in a row, more thinking did not help: switch to a more powerful model.",
        calm = "$calm turns with code changes and green tests, none struggling: the task looks easy, downgrade to a lighter model or lower the thinking effort to save tokens.",
    )

    fun computeView(state: EffortState?, raw: Map<String, Any?>? = null, fallbackThreshold: Int = DEFAULT_THRESHOLD): EffortView {
        if (state == null) {
            return EffortView(
                level = Level.IDLE, text = "Effort -",
                tooltip = "Effort Guard: no data for this folder yet. Use Copilot agent mode or the CLI here.",
                streak = 0, threshold = fallbackThreshold, calm = 0, calmThreshold = DEFAULT_CALM,
                segments = fallbackThreshold.coerceIn(1, 10), filled = 0, timeline = emptyList(),
                action = null, hint = null, messages = adviceMessages(0, fallbackThreshold, 0),
                kind = null, session = null, sessions = emptyList(), cwd = null, updated = null, resetAt = null,
            )
        }
        val threshold = state.threshold ?: fallbackThreshold
        val calmThreshold = state.calmThreshold ?: DEFAULT_CALM
        val level = levelOf(state, fallbackThreshold)
        val messages = adviceMessages(state.streak, threshold, state.calm)
        val action = when (level) {
            Level.WARN -> if (state.streak >= threshold * 2) Action.MODEL_UP else Action.THINKING_UP
            Level.CALM -> Action.DOWN
            else -> null
        }
        val kind = state.lane ?: sessionKind(state.session?.source)
        val tag = if (kind != null) " ($kind session)" else ""
        val base = when (action) {
            Action.MODEL_UP -> messages.escalate
            Action.THINKING_UP -> messages.warn
            Action.DOWN -> messages.calm
            null -> null
        }
        val hint = base?.let { it + tag }
        val lines = ArrayList<String>()
        lines.add("Effort Guard: ${state.streak}/$threshold struggling turns in a row")
        lines.add("Turns logged: ${state.log.size}, struggling: ${state.log.count { it }}")
        if (state.struggling) lines.add("Current turn: struggling (${state.reason})")
        state.lanes.forEach { lines.add("${it.label}: ${it.streak}/$threshold in a row" + if (it.struggling) ", current turn struggling" else "") }
        if (hint != null) lines.add(hint)
        val q = qualitySummary(state.entries)
        if (q.score != null) lines.add("Result quality: ${q.score}% (${q.level}) over ${q.rated} turns")
        return EffortView(
            level = level,
            text = "${level.emoji} ${textBar(state.streak, threshold)} ${state.streak}/$threshold",
            tooltip = lines.joinToString("\n"),
            streak = state.streak, threshold = threshold, calm = state.calm, calmThreshold = calmThreshold,
            segments = threshold.coerceIn(1, 10), filled = state.streak.coerceAtMost(threshold.coerceIn(1, 10)),
            timeline = state.log.takeLast(24),
            action = action, hint = hint, messages = messages,
            kind = kind, session = state.session, sessions = state.sessions,
            cwd = state.cwd, updated = state.updated, resetAt = raw?.get("resetAt") as? String,
            pauses = state.entries.takeLast(24).map { it.pause }, pausedTurns = Insights.pausedTurns(state.entries),
            channels = Insights.byChannel(state.entries), agents = Insights.byAgent(state.entries),
            history = dailyHistory(state.entries), reasons = reasonCounts(state.entries),
            quality = qualitySummary(state.entries), lastVote = state.entries.lastOrNull()?.vote,
            lanes = state.lanes,
        )
    }

    /** Which notification to show, if any: when the streak crosses the threshold, twice the threshold, or the calm threshold. */
    /**
     * With Chat and CLI lanes each lane is compared with its own previous value (same as lib.js):
     * the main view follows one lane or the other, so its streak jumps between the two and would
     * raise the same notification again at every switch.
     */
    fun shouldNotify(prev: EffortState?, cur: EffortState?, fallbackThreshold: Int = DEFAULT_THRESHOLD): Notice? {
        if (cur == null) return null
        val threshold = cur.threshold ?: fallbackThreshold
        val calmThreshold = cur.calmThreshold ?: DEFAULT_CALM
        // (previous streak, streak, previous calm, calm) of each lane, or of the whole state without lanes.
        val pairs: List<IntArray> = if (cur.lanes.isEmpty()) {
            listOf(intArrayOf(prev?.streak ?: 0, cur.streak, prev?.calm ?: 0, cur.calm))
        } else {
            cur.lanes.map { lane ->
                val before = prev?.lanes?.firstOrNull { it.kind == lane.kind }
                // A lane seen for the first time is compared with the state before lanes existed.
                val old = prev != null && prev.lanes.isEmpty()
                intArrayOf(before?.streak ?: if (old) prev!!.streak else 0, lane.streak, before?.calm ?: if (old) prev!!.calm else 0, lane.calm)
            }
        }
        if (pairs.any { it[1] >= threshold * 2 && it[0] < threshold * 2 }) return Notice.ESCALATE
        if (pairs.any { it[1] >= threshold && it[0] < threshold }) return Notice.WARN
        if (pairs.any { it[3] >= calmThreshold && it[2] < calmThreshold }) return Notice.CALM
        return null
    }

    /** Turns per local day for the last `days` days, oldest first, empty days included. */
    fun dailyHistory(entries: List<LogEntry>, days: Int = 14, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): List<DayCount> {
        val today = now.atZone(zone).toLocalDate()
        val keys = (days - 1 downTo 0).map { today.minusDays(it.toLong()).toString() }
        val turns = HashMap<String, Int>()
        val bad = HashMap<String, Int>()
        for (e in entries) {
            val day = try { Instant.parse(e.ts ?: continue).atZone(zone).toLocalDate().toString() } catch (_: Exception) { continue }
            turns.merge(day, 1, Int::plus)
            if (e.struggled) bad.merge(day, 1, Int::plus)
        }
        return keys.map { DayCount(it, turns[it] ?: 0, bad[it] ?: 0) }
    }

    /** Reasons of the struggling turns, most frequent first. */
    fun reasonCounts(entries: List<LogEntry>): List<Pair<String, Int>> =
        entries.filter { it.struggled }.groupingBy { it.reason ?: "unknown" }.eachCount()
            .entries.sortedByDescending { it.value }.map { it.key to it.value }

    /** 0..1 for one closed turn; null when there is no signal. A vote overrides the rest. */
    fun qualityOf(e: LogEntry): Double? {
        if (e.vote == "up") return 1.0
        if (e.vote == "down") return 0.0
        if (e.tests == null && !e.rework && e.reedits == 0) return null
        var q = 1.0
        if (e.tests == "red") q -= 0.5
        if (e.rework) q -= 0.4
        if (e.reedits > 0) q -= 0.2
        return maxOf(0.0, Math.round(q * 100) / 100.0)
    }

    fun qualitySummary(entries: List<LogEntry>, n: Int = 20): Quality {
        val rated = entries.filter { qualityOf(it) != null }.takeLast(n)
        val counts = linkedMapOf(
            "green" to rated.count { it.tests == "green" },
            "red" to rated.count { it.tests == "red" },
            "rework" to rated.count { it.rework },
            "reedits" to rated.count { it.reedits > 0 },
            "up" to rated.count { it.vote == "up" },
            "down" to rated.count { it.vote == "down" },
        )
        if (rated.isEmpty()) return Quality(null, "unknown", 0, counts)
        val score = Math.round(rated.sumOf { qualityOf(it)!! } / rated.size * 100).toInt()
        val level = when {
            score >= 75 -> "good"
            score >= 50 -> "fair"
            else -> "poor"
        }
        return Quality(score, level, rated.size, counts)
    }

    /** Same lock as the hooks: a directory next to state.json. Gives up after ~1.5 s. */
    private fun <T> withStateLock(file: Path, fn: () -> T): T {
        val lock = file.resolveSibling(file.fileName.toString() + ".lock")
        var held = false
        var i = 0
        while (i < 75 && !held) {
            try {
                Files.createDirectory(lock)
                held = true
            } catch (_: Exception) {
                try {
                    if (System.currentTimeMillis() - Files.getLastModifiedTime(lock).toMillis() > 5000) {
                        Files.deleteIfExists(lock)
                        continue
                    }
                } catch (_: Exception) {
                }
                Thread.sleep(20)
            }
            i++
        }
        try {
            return fn()
        } finally {
            if (held) try { Files.deleteIfExists(lock) } catch (_: Exception) {}
        }
    }

    private fun writeAtomic(file: Path, raw: Map<String, Any?>) {
        val tmp = file.resolveSibling("state.json.${ProcessHandle.current().pid()}.ide.tmp")
        Files.writeString(tmp, Json.stringify(raw))
        try {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
            Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING)
        }
        cache.remove(file)
    }

    /** Puts "up" or "down" on the last closed turn; the same vote again removes it. Returns the vote now set. */
    fun voteLast(dir: Path, vote: String): String? {
        val file = dir.resolve("state.json")
        return withStateLock(file) {
            val raw = LinkedHashMap(Json.parseObject(Files.readString(file)))
            val log = (raw["log"] as? List<*>)?.toMutableList() ?: return@withStateLock null
            if (log.isEmpty()) return@withStateLock null
            val last = LinkedHashMap((log.last() as? Map<*, *>)?.entries?.associate { it.key.toString() to it.value } ?: emptyMap())
            val next = if (last["vote"] == vote) null else vote
            if (next == null) last.remove("vote") else last["vote"] = next
            log[log.size - 1] = last
            raw["log"] = log
            writeAtomic(file, raw)
            next
        }
    }

    /** Flag file next to the hooks: they check it on every event, so no restart of the IDE is needed. */
    const val CAPTURE_FLAG = "debug-capture"

    fun captureFlag(home: Path): Path = home.resolve("effort-guard").resolve(CAPTURE_FLAG)

    /** Same limit as the hooks: a flag older than this is removed and the capture is off. */
    const val CAPTURE_HOURS = 24L

    /** When the running capture stops, or null when it is off. */
    fun captureExpiry(home: Path, now: Instant = Instant.now()): Instant? {
        val file = captureFlag(home)
        return try {
            val until = Files.getLastModifiedTime(file).toInstant().plusSeconds(CAPTURE_HOURS * 3600)
            if (now.isBefore(until)) return until
            Files.deleteIfExists(file)
            null
        } catch (_: Exception) {
            null
        }
    }

    fun captureOn(home: Path, now: Instant = Instant.now()): Boolean = captureExpiry(home, now) != null

    fun setCapture(home: Path, on: Boolean): Boolean {
        val file = captureFlag(home)
        if (on) {
            Files.createDirectories(file.parent)
            Files.writeString(file, "Payload capture is on: it stops by itself after $CAPTURE_HOURS hours, or delete this file (or use the plugin button).\n")
        } else {
            Files.deleteIfExists(file)
        }
        return on
    }

    /** Command (and environment) that prints the value-free summary of the captured payloads of one project. */
    fun payloadSummaryCommand(home: Path, stateDir: Path): Pair<List<String>, Map<String, String>>? {
        val script = home.resolve("effort-guard").resolve("effort-guard.mjs")
        if (!Files.exists(script)) return null
        return listOf("node", script.toString(), "payloads") to mapOf("EFFORT_GUARD_DIR" to stateDir.toString(), "COPILOT_HOME" to home.toString())
    }

    const val CONFIG_FILE = ".effort-guard.json"

    /** Per-project thresholds read by the hooks; other keys of the file are kept. */
    fun writeConfig(folder: Path, threshold: Int, calmThreshold: Int): Path {
        val file = folder.resolve(CONFIG_FILE)
        val current = try { Json.parseObject(Files.readString(file).removePrefix("\uFEFF")) } catch (_: Exception) { emptyMap() }
        val next = LinkedHashMap(current)
        next["threshold"] = threshold
        next["calmThreshold"] = calmThreshold
        Files.writeString(file, Json.stringify(next) + "\n")
        return file
    }

    fun readConfig(folder: Path): Map<String, Any?> =
        try { Json.parseObject(Files.readString(folder.resolve(CONFIG_FILE)).removePrefix("\uFEFF")) } catch (_: Exception) { emptyMap() }

    fun ageText(iso: String?, now: Instant = Instant.now()): String {
        if (iso == null) return "-"
        val t = try { Instant.parse(iso) } catch (_: Exception) { return "-" }
        val s = maxOf(0L, now.epochSecond - t.epochSecond)
        return when {
            s < 60 -> "${s}s ago"
            s < 3600 -> "${s / 60} min ago"
            s < 86400 -> "${s / 3600} h ago"
            else -> "${s / 86400} d ago"
        }
    }
}
