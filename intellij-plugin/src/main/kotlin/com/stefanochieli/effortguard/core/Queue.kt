package com.stefanochieli.effortguard.core

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths

/** A git worktree where a queue of agents works, next to the project. */
data class Worktree(val folder: String, val name: String, val branch: String?)

/** One session that ran in a queue worktree. */
data class QueueSession(val session: SessionInfo, val name: String, val folder: String, val branch: String?)

// A queue of agents works in its own git worktree: a folder named `<project>-agent` or a
// worktree on an `agent/queue-*` branch. Its hooks write their own state (one per folder),
// so without this its sessions would never show in the project (same rules as lib.js).
object Queue {
    private val QUEUE_BRANCH = Regex("^agent/queue")
    private const val SUFFIX = "-agent"
    private val WORKTREE_POINTER = Regex("""^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$""")

    private fun readText(file: Path): String? = try {
        Files.readString(file).trim()
    } catch (_: Exception) {
        null
    }

    private fun path(p: String): Path? = try {
        Paths.get(p)
    } catch (_: Exception) {
        null
    }

    /** The linked worktrees of `folder` that look like a queue, plus a sibling `<folder>-agent`. */
    fun worktrees(folder: String): List<Worktree> {
        val root = path(folder) ?: return emptyList()
        val out = LinkedHashMap<String, Worktree>()
        fun add(dir: Path, branch: String?) {
            val key = EffortCore.norm(dir.toString())
            if (key.isNotEmpty() && key != EffortCore.norm(folder)) out.putIfAbsent(key, Worktree(dir.toString(), dir.fileName?.toString() ?: key, branch))
        }
        val registry = root.resolve(".git").resolve("worktrees")
        if (Files.isDirectory(registry)) {
            val entries = try {
                Files.newDirectoryStream(registry).use { ds -> ds.toList() }
            } catch (_: Exception) {
                emptyList()
            }
            for (meta in entries.sorted()) {
                val pointer = readText(meta.resolve("gitdir")) ?: continue // <worktree>/.git
                val dir = path(pointer)?.let { meta.resolve(it).normalize().parent } ?: continue
                val head = readText(meta.resolve("HEAD")).orEmpty()
                val branch = if (head.startsWith("ref: refs/heads/")) head.removePrefix("ref: refs/heads/") else null
                if ((branch != null && QUEUE_BRANCH.containsMatchIn(branch)) || dir.fileName?.toString()?.endsWith(SUFFIX) == true) add(dir, branch)
            }
        }
        path(folder.trimEnd('/', '\\') + SUFFIX)?.let { if (Files.isDirectory(it)) add(it, null) }
        return out.values.toList()
    }

    /**
     * The project a folder belongs to: the main checkout for a linked git worktree or for a
     * `<project>-agent` sibling, else the folder itself. Groups a queue with its project in the CSV.
     */
    fun projectGroup(cwd: String): String {
        if (cwd.isEmpty()) return ""
        val dir = path(cwd) ?: return cwd
        val main = readText(dir.resolve(".git"))?.let { WORKTREE_POINTER.find(it) }?.groupValues?.get(1)
        if (main != null) return dir.resolve(main).normalize().toString()
        val trimmed = cwd.trimEnd('/', '\\')
        if (trimmed.endsWith(SUFFIX)) {
            val candidate = trimmed.removeSuffix(SUFFIX)
            if (path(candidate)?.let { Files.isDirectory(it) } == true) return candidate
        }
        return cwd
    }

    private fun inQueue(projects: List<Project>, worktrees: List<Worktree>): List<Pair<Worktree, Project>> =
        worktrees.flatMap { wt ->
            projects.filter { p -> p.state.cwd?.let { EffortCore.isInside(it, wt.folder) } == true }.map { wt to it }
        }

    /** Sessions of the queue worktrees, most recent first. */
    fun sessions(projects: List<Project>, worktrees: List<Worktree>, limit: Int = 5): List<QueueSession> =
        inQueue(projects, worktrees)
            .flatMap { (wt, p) -> p.state.sessions.filter { !it.id.isNullOrEmpty() }.map { QueueSession(it, wt.name, wt.folder, wt.branch) } }
            .sortedByDescending { it.session.last.orEmpty() }
            .take(limit)

    /** Queue agents keep their own state: the table by agent reads their logs with the folder's. */
    fun withAgents(view: EffortView, current: Project?, projects: List<Project>, worktrees: List<Worktree>): EffortView {
        val extra = inQueue(projects, worktrees).map { it.second }.distinctBy { it.dir }.filter { it.dir != current?.dir }
        if (extra.isEmpty()) return view
        val entries = (listOfNotNull(current) + extra).flatMap { it.state.entries }.sortedBy { it.ts.orEmpty() }
        return view.copy(agents = Insights.byAgent(entries), agentsWithQueue = true)
    }

    /**
     * "last hook" of each lane counts the queue worktrees too: the queue runs in its own folder,
     * so the main folder's lane can look idle while the queue's agent has just worked. Only the
     * time changes (`viaQueue` says so).
     */
    fun withActivity(view: EffortView, projects: List<Project>, worktrees: List<Worktree>): EffortView {
        if (view.lanes.isEmpty()) return view
        val states = inQueue(projects, worktrees).map { it.second.state }
        val lanes = view.lanes.map { lane ->
            val newest = states.flatMap { it.lanes }.filter { it.kind == lane.kind }.mapNotNull { it.last }.maxOrNull()
            if (newest != null && newest > lane.last.orEmpty()) lane.copy(last = newest, viaQueue = true) else lane
        }
        return view.copy(lanes = lanes)
    }
}
