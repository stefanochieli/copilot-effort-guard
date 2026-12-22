plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.5.0"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "com.stefanochieli"
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        // Built against IntelliJ IDEA 2024.2; works on every newer IDE of the IntelliJ Platform
        // (IDEA, Android Studio, WebStorm, PyCharm, ...) because it only uses stable APIs.
        intellijIdeaCommunity("2024.2.4")
    }
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

kotlin {
    jvmToolchain(21)
}

intellijPlatform {
    pluginConfiguration {
        version = project.version.toString()
        ideaVersion {
            sinceBuild = "242"
            untilBuild = provider { null }
        }
    }
    // The zip is also attached to the GitHub Release (install from disk). The release
    // workflow publishes it to the JetBrains Marketplace with `publishPlugin` when the
    // secret JETBRAINS_PUBLISH_TOKEN is set (exposed as PUBLISH_TOKEN).
    publishing {
        token = providers.environmentVariable("PUBLISH_TOKEN")
    }
    buildSearchableOptions = false
}

// The hooks and their installer go into the jar (/hooks), so the IDE can install and update
// them without a clone of the repository (same content as scripts/bundle-hooks.mjs for VS Code).
val bundleHooks = tasks.register("bundleHooks") {
    val src = layout.projectDirectory.dir("../src")
    val installer = layout.projectDirectory.file("../scripts/install.mjs")
    val output = layout.buildDirectory.dir("generated/hooks")
    val pluginVersion = providers.gradleProperty("pluginVersion")
    inputs.dir(src)
    inputs.file(installer)
    inputs.property("pluginVersion", pluginVersion)
    outputs.dir(output)
    doLast {
        val out = output.get().asFile.resolve("hooks")
        out.deleteRecursively()
        out.resolve("src").mkdirs()
        out.resolve("scripts").mkdirs()
        val modules = src.asFile.listFiles { f -> f.name.endsWith(".mjs") }!!.sortedBy { it.name }
        modules.forEach { it.copyTo(out.resolve("src/${it.name}")) }
        installer.asFile.copyTo(out.resolve("scripts/install.mjs"))
        out.resolve("files.txt").writeText((modules.map { "src/${it.name}" } + "scripts/install.mjs").joinToString("\n", postfix = "\n"))
        out.resolve("package.json").writeText("""{"type":"module","version":"${pluginVersion.get()}"}""" + "\n")
    }
}

sourceSets.main { resources.srcDir(bundleHooks) }

tasks.test {
    useJUnitPlatform()
}
