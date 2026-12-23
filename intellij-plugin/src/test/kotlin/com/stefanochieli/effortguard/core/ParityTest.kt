package com.stefanochieli.effortguard.core

import java.nio.file.Files
import java.nio.file.Path
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Queue worktrees, pauses, channels, CSV export and hook install: the parts shared with VS Code. */
class ParityTest {
    private fun entries(json: String) = EffortCore.toState(Json.parseObject("""{"log":$json}""")).entries

    private fun write(file: Path, text: String) {
        Files.createDirectories(file.parent)
        Files.writeString(file, text)
    }

    @Test
    fun dailyHistoryFollowsTheLocalDay() {
        val log = entries("""[{"ts":"2026-12-21T23:30:00Z","struggled":true}]""")
        val now = Instant.parse("2026-12-22T09:00:00Z")
        val rome = EffortCore.dailyHistory(log, 2, now, ZoneId.of("Europe/Rome"))
        assertEquals(listOf(DayCount("2026-12-21", 0, 0), DayCount("2026-12-22", 1, 1)), rome)
        assertEquals(1, EffortCore.dailyHistory(log, 2, now, ZoneOffset.UTC).first().turns)
    }

    @Test
    fun channelsAndPauses() {
        val log = entries(
            """[{"struggled":false},{"struggled":true,"reason":"tool_error","kind":"cli","session":"s1","agent":"planner","pause":149},{"struggled":false,"kind":"cli"}]""",
        )
        val by = Insights.byChannel(log).associateBy { it.kind }
        assertEquals(listOf("Agent", "Chat", "CLI", "App", "Before the split"), by.values.map { it.label })
        assertEquals(2, by["cli"]!!.turns)
        assertEquals(50, by["cli"]!!.rate)
        assertEquals(listOf("tool_error" to 1), by["cli"]!!.reasons)
        assertEquals(1, by["unknown"]!!.turns)
        assertNull(by["chat"]!!.rate)
        assertEquals(listOf(PausedTurn(null, "CLI", "s1", "planner", 149.0)), Insights.pausedTurns(log))
        assertEquals("2h29m", Insights.minutesText(149.0))
        assertEquals("45 min", Insights.minutesText(45.0))
        assertEquals("09/12 15:30", Insights.whenText("2026-12-09T14:30:04Z", ZoneId.of("Europe/Rome")))
        assertEquals("", Insights.whenText("t"))
    }

    @Test
    fun byAgentCountsTheQueueWorktreesAndTheCaptureExpires() {
        val log = entries(
            """[{"struggled":false},{"struggled":true,"reason":"tool_error","agent":"implementer","tests":"green"},{"struggled":false,"agent":"implementer"},{"struggled":false,"agent":"validator"}]""",
        )
        assertEquals(
            listOf(listOf("implementer", 2, 50, 100), listOf("validator", 1, 0, null)),
            Insights.byAgent(log).map { listOf(it.agent, it.turns, it.rate, it.quality.score) },
        )
        val main = Project(Path.of("main"), mapOf("cwd" to "/p/app", "log" to emptyList<Any?>()))
        val queue = Project(Path.of("queue"), mapOf("cwd" to "/p/app-agent", "log" to listOf(mapOf("struggled" to false, "agent" to "implementer"))))
        val view = Queue.withAgents(EffortCore.computeView(main.state), main, listOf(main, queue), listOf(Worktree("/p/app-agent", "app-agent", null)))
        assertEquals(listOf("implementer"), view.agents.map { it.agent })
        assertTrue(view.agentsWithQueue)

        val home = Files.createTempDirectory("eg-capture")
        EffortCore.setCapture(home, true)
        val until = assertNotNull(EffortCore.captureExpiry(home))
        assertFalse(EffortCore.captureOn(home, until.plusSeconds(1)))
        assertFalse(Files.exists(EffortCore.captureFlag(home)))
    }

    @Test
    fun csvHasTheSameColumnsAsVsCode() {
        val raw = Json.parseObject(
            """{"cwd":"/no/a,b","log":[{"ts":"t2","struggled":false,"reason":null,"streak":0,"tests":"green","kind":"cli","session":"ab12","agent":"reviewer","episode":"gap","cleared":"tool_error","pause":149,"plan":"current-plan.md","missingReads":2,"files":3,"denied":1,"gapMin":149}]}""",
        )
        val lines = Insights.toCsv(listOf(Project(Path.of("d"), raw))).trimEnd().lines()
        assertEquals(
            "project,timestamp,struggled,reason,streak,tests,rework,reedits,vote,quality,kind,session,agent,episode,cleared,pause_min,group,plan,missing_reads,files,denied,gap_min",
            lines[0],
        )
        assertEquals("\"/no/a,b\",t2,false,,0,green,,,,1,CLI,ab12,reviewer,gap,tool_error,149,\"/no/a,b\",current-plan.md,2,3,1,149", lines[1])
    }

    @Test
    fun queueWorktreesSessionsAndActivity() {
        val base = Files.createTempDirectory("eg-queue").toRealPath()
        val main = base.resolve("app")
        val sibling = base.resolve("app-agent")
        val linked = base.resolve("wt-1")
        val other = base.resolve("wt-2")
        for (dir in listOf(sibling, linked, other)) Files.createDirectories(dir)
        for ((name, dir, branch) in listOf(Triple("wt-1", linked, "agent/queue-7"), Triple("wt-2", other, "feature/x"))) {
            val meta = main.resolve(".git/worktrees/$name")
            write(meta.resolve("gitdir"), dir.resolve(".git").toString() + "\n")
            write(meta.resolve("HEAD"), "ref: refs/heads/$branch\n")
            write(dir.resolve(".git"), "gitdir: $meta\n")
        }
        val worktrees = Queue.worktrees(main.toString())
        assertEquals(listOf("wt-1", "app-agent"), worktrees.map { it.name })
        assertEquals("agent/queue-7", worktrees[0].branch)
        assertEquals(emptyList(), Queue.worktrees(base.resolve("missing").toString()))

        assertEquals(main.toString(), Queue.projectGroup(main.toString()))
        assertEquals(main.toString(), Queue.projectGroup(sibling.toString()))
        assertEquals(main.toString(), Queue.projectGroup(linked.toString()))
        val lonely = base.resolve("lonely-agent").toString()
        assertEquals(lonely, Queue.projectGroup(lonely), "no project next to it: its own group")

        fun project(cwd: Path, id: String, last: String) = Project(
            cwd,
            mapOf("cwd" to cwd.toString(), "sessions" to listOf(mapOf("source" to "cli", "id" to id, "last" to last)), "lanes" to mapOf("cli" to mapOf("last" to last))),
        )
        val projects = listOf(project(main, "m", "2026-12-01T10:00:00Z"), project(sibling, "q", "2026-12-01T11:00:00Z"))
        assertEquals(listOf("q"), Queue.sessions(projects, worktrees).map { it.session.id })
        val view = Queue.withActivity(EffortCore.computeView(projects[0].state), projects, worktrees)
        assertEquals("2026-12-01T11:00:00Z", view.lanes.single().last)
        assertTrue(view.lanes.single().viaQueue)
    }

    @Test
    fun installsAndUpdatesTheBundledHooks() {
        val home = Files.createTempDirectory("eg-home")
        assertTrue(Hooks.bundledFiles().contains("src/effort-guard.mjs"))
        val version = assertNotNull(Hooks.bundledVersion())
        assertFalse(Hooks.status(home).installed)

        val first = Hooks.install(home)
        assertTrue(first.ok, first.output)
        assertTrue(first.configChanged)
        val installed = Hooks.status(home)
        assertTrue(installed.user)
        assertFalse(installed.outdated)

        // An older copy is updated by itself; same version with other code only offered; a newer one left alone.
        val pkg = home.resolve("effort-guard/package.json")
        Files.writeString(home.resolve("effort-guard/detect.mjs"), "// old\n")
        assertTrue(Hooks.status(home).outdated)
        assertFalse(Hooks.status(home).autoUpdate)
        Files.writeString(pkg, """{"type":"module","version":"0.0.1"}""")
        assertTrue(Hooks.status(home).autoUpdate)
        Files.writeString(pkg, """{"type":"module","version":"999.0.0"}""")
        assertFalse(Hooks.status(home).outdated)

        Files.writeString(pkg, """{"type":"module","version":"0.0.1"}""")
        val update = Hooks.install(home)
        assertTrue(update.ok, update.output)
        assertFalse(update.configChanged, "the hook config did not change: no restart needed")
        assertTrue(Files.readString(pkg).contains(version))
        assertFalse(Hooks.status(home).outdated)
    }

    @Test
    fun installWithoutNodeSaysSo() {
        val result = Hooks.install(Files.createTempDirectory("eg-nonode"), mapOf("PATH" to ""))
        assertFalse(result.ok)
        assertTrue(result.output.contains("Node.js"))
        assertEquals(-1, Hooks.compareVersions("0.20.9", "0.20.12"))
    }
}
