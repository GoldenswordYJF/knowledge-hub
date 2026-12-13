pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "KnowledgeHubAndroid"

include(":app")
include(":core:designsystem")
include(":core:model")
include(":core:datastore")
include(":core:network")
include(":core:auth")
include(":core:database")
include(":core:data")
include(":core:ui")
include(":core:markdown")
include(":feature:login")
include(":feature:workbench")
include(":feature:space")
include(":feature:reader")
include(":feature:editor")
include(":feature:search")
include(":feature:assistant")
include(":feature:uploads")
include(":feature:profile")
include(":feature:secretary")
