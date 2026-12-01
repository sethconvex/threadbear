// For GitHub's Android jobs only (gradle-ci.sh passes it): fetch Maven
// Central's files from Google's copy of it, with Central itself after it.
// On 1 Dec 2026 Central answered GitHub's runners with HTTP 429 (rate
// limited) and with 404s for files it has (kotlin-stdlib, guava, the
// Kotlin plugin), on three runs in a row, and no retry got through. A 429
// stops Gradle rather than sending it on to the next repository, so the
// mirror has to be asked first. settings.gradle.kts stays as it is, so
// F-Droid's build from source uses only the usual repositories.
val centralMirror = "https://maven-central.storage-download.googleapis.com/maven2/"

fun RepositoryHandler.mirrorBeforeCentral() {
    val mirror = maven {
        name = "MavenCentralMirror"
        url = uri(centralMirror)
    }
    remove(mirror)
    // mavenCentral() is named MavenRepo; take its place, pushing it after.
    val central = indexOfFirst { it.name == "MavenRepo" }
    add(if (central >= 0) central else 0, mirror)
}

settingsEvaluated {
    pluginManagement.repositories.mirrorBeforeCentral()
    dependencyResolutionManagement.repositories.mirrorBeforeCentral()
}
