package com.stefanochieli.effortguard.core

import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit

/**
 * State of the installed hooks. `autoUpdate`: safe to overwrite without asking, i.e. the copy
 * comes from an older release (or from one that did not record its version).
 */
data class HooksStatus(val installed: Boolean, val user: Boolean, val repo: Boolean, val outdated: Boolean, val autoUpdate: Boolean)

/** Outcome of one installer run: `configChanged` means Copilot must be restarted to see it. */
data class InstallResult(val ok: Boolean, val output: String, val configChanged: Boolean)

/**
 * The hooks packed in the plugin (build.gradle.kts copies src/ and scripts/install.mjs into
 * /hooks of the jar), so the IDE can install and update them without a clone of the repository.
 */
object Hooks {
    private fun resource(name: String): String? =
        Hooks::class.java.getResourceAsStream("/hooks/$name")?.use { it.readBytes().toString(Charsets.UTF_8) }

    /** Relative paths of the bundled files; empty in a build without them. */
    fun bundledFiles(): List<String> = resource("files.txt")?.lines()?.filter { it.isNotBlank() }.orEmpty()

    fun bundledVersion(): String? = resource("package.json")?.let { version(it) }

    private fun version(packageJson: String): String? = try {
        Json.parseObject(packageJson)["version"] as? String
    } catch (_: Exception) {
        null
    }

    /** -1, 0 or 1 for two x.y.z versions. */
    fun compareVersions(a: String, b: String): Int {
        val x = a.split('.').map { it.toIntOrNull() ?: 0 }
        val y = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until 3) {
            val d = x.getOrElse(i) { 0 }.compareTo(y.getOrElse(i) { 0 })
            if (d != 0) return Integer.signum(d)
        }
        return 0
    }

    private fun userConfig(home: Path): Path = home.resolve("hooks").resolve("effort-guard.json")

    private fun lf(s: String) = s.replace("\r\n", "\n")

    private fun readOrNull(file: Path): String? = try {
        lf(Files.readString(file))
    } catch (_: Exception) {
        null
    }

    fun status(
        home: Path,
        folders: List<String> = emptyList(),
        version: String? = bundledVersion(),
        modules: Map<String, String> = bundledModules(),
    ): HooksStatus {
        val user = Files.exists(userConfig(home))
        val repo = folders.any { File(it, ".github/hooks/effort-guard.json").exists() }
        // Every bundled module, not only the entry point: a release can change detect.mjs alone.
        var outdated = user && modules.any { (name, text) -> readOrNull(home.resolve("effort-guard").resolve(name)) != lf(text) }
        val installed = readOrNull(home.resolve("effort-guard").resolve("package.json"))?.let { version(it) }
        val age = if (installed != null && version != null) compareVersions(installed, version) else null
        if (age == 1) outdated = false // a newer copy is left alone
        return HooksStatus(user || repo, user, repo, outdated, outdated && version != null && (age == null || age == -1))
    }

    private fun bundledModules(): Map<String, String> =
        bundledFiles().filter { it.startsWith("src/") }.associate { it.removePrefix("src/") to resource(it).orEmpty() }

    /** `node` on the given PATH: a desktop IDE does not always inherit the PATH of the shell. */
    fun findNode(env: Map<String, String>): String? {
        val path = env["PATH"] ?: env["Path"] ?: return null
        val names = if (File.separatorChar == '\\') listOf("node.exe", "node.cmd") else listOf("node")
        return path.split(File.pathSeparatorChar).filter { it.isNotBlank() }
            .flatMap { dir -> names.map { File(dir, it) } }
            .firstOrNull { it.isFile && it.canExecute() }?.absolutePath
    }

    /** Runs the bundled installer for the user (`install.mjs --user`), like the VS Code extension does. */
    fun install(home: Path, env: Map<String, String> = System.getenv()): InstallResult {
        val files = bundledFiles()
        if (files.isEmpty()) return InstallResult(false, "This build of the plugin has no bundled hooks.", false)
        val node = findNode(env)
            ?: return InstallResult(false, "Node.js 20 or later was not found in the PATH. Install it from https://nodejs.org and try again.", false)
        val dir = Files.createTempDirectory("effort-guard-hooks")
        return try {
            for (name in files + "package.json") {
                val target = dir.resolve(name)
                Files.createDirectories(target.parent)
                Files.writeString(target, resource(name) ?: error("missing resource $name"))
            }
            val before = readOrNull(userConfig(home))
            val log = dir.resolve("install.log")
            val process = ProcessBuilder(node, dir.resolve("scripts").resolve("install.mjs").toString(), "--user")
                .redirectErrorStream(true).redirectOutput(log.toFile())
                .apply {
                    environment().clear()
                    environment().putAll(env)
                    environment()["COPILOT_HOME"] = home.toString()
                }
                .start()
            val done = process.waitFor(30, TimeUnit.SECONDS)
            if (!done) process.destroyForcibly()
            val output = readOrNull(log)?.trim().orEmpty()
            InstallResult(done && process.exitValue() == 0, if (done) output else "The installer did not answer in 30 s.", readOrNull(userConfig(home)) != before)
        } catch (e: Exception) {
            InstallResult(false, e.message.orEmpty(), false)
        } finally {
            dir.toFile().deleteRecursively()
        }
    }
}
