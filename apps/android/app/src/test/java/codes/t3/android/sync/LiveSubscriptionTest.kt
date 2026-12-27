package codes.t3.android.sync

import codes.t3.android.data.ProjectDao
import codes.t3.android.data.ProjectEntity
import codes.t3.android.protocol.RpcFailureException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveSubscriptionTest {
    private val marker = Json.parseToJsonElement("""{"kind":"synchronized"}""")
    private val cached = Json.parseToJsonElement(
        """{"kind":"snapshot","cached":true,"snapshotSequence":40,"projection":{"thread":{"id":"t"}},"historyCursor":"page","hasMoreHistory":true}""",
    ).jsonObject

    @Test
    fun hangingInitialSyncRetriesButAQuietCurrentThreadCanStayOpen() = runTest {
        var attempts = 0
        var probes = 0
        val live = liveSubscription {
            attempts++
            flow {
                if (attempts > 1) emit(marker)
                awaitCancellation()
            }.watchThreadSync {
                probes++
                if (attempts == 1 || probes == 3) error("Destination stopped responding")
            }
        }
        live.first { attempts == 3 }
        assertEquals(3, attempts)
        assertEquals(3, probes)
    }

    @Test
    fun aLongMultipartDownloadDoesNotRestartOrQueueProbesBehindIt() = runTest {
        var frames = 0L
        val values = flow {
            repeat(14) {
                delay(5_000)
                frames++
            }
            emit(marker)
        }.watchThreadSync({ frames }) { error("Probe would be blocked by the download") }.toList()
        assertEquals(listOf(marker), values)
    }

    @Test
    fun progressDuringAProbeAlsoResetsTheSilenceDeadline() = runTest {
        var frames = 0L
        val values = flow {
            repeat(6) {
                delay(16_900)
                frames++
            }
            emit(marker)
        }.watchThreadSync({ frames }) { delay(5_000) }.toList()
        assertEquals(listOf(marker), values)
    }

    @Test
    fun slowSnapshotAndEventAtTheProbeDeadlineBothReachTheConsumer() = runTest {
        val snapshot = Json.parseToJsonElement("""{"kind":"snapshot","snapshotSequence":4}""")
        val event = Json.parseToJsonElement("""{"kind":"event","sequence":5}""")
        val next = Json.parseToJsonElement("""{"kind":"event","sequence":6}""")
        var probes = 0
        val values = flow {
            delay(17_000L)
            emit(snapshot)
            emit(marker)
            delay(30_000L)
            emit(event)
            delay(1L)
            emit(next)
        }.watchThreadSync { probes++ }.toList()
        assertTrue(probes >= 1)
        assertEquals(listOf(snapshot, marker, event, next), values)
    }

    @Test
    fun rejectedAndEndedSubscriptionsResumeAfterTheLastCommittedEvent() = runTest {
        val attempts = mutableListOf<Long>()
        var cursor = 55L
        val live = liveSubscription {
            attempts.add(cursor)
            flow {
                when (attempts.size) {
                    1 -> throw RpcFailureException("1", "Subscription rejected")
                    2 -> emit(Json.parseToJsonElement("""{"kind":"event","sequence":56}"""))
                    else -> emit(Json.parseToJsonElement("""{"kind":"event","sequence":57}"""))
                }
            }
        }
        live.first {
            cursor = it.getValue("sequence").jsonPrimitive.long
            cursor == 57L
        }
        assertEquals(listOf(55L, 55L, 56L), attempts)
    }

    @Test
    fun focusedStreamBoundsRetriesAndResetsAfterCatchingUp() = runTest {
        val attempts = mutableListOf<Long>()
        val live = liveSubscription(maxBackoffMs = 8_000L) {
            attempts.add(testScheduler.currentTime)
            flow {
                if (attempts.size >= 7) emit(marker)
            }
        }
        live.first { attempts.size == 8 }
        assertEquals(
            listOf(0L, 500L, 1_500L, 3_500L, 7_500L, 15_500L, 23_500L, 24_000L),
            attempts,
        )
    }

    @Test
    fun cachedShellDoesNotConfirmAPullOrWaitForTheLocalSocketToClose() = runTest {
        val refresh = ShellRefresh()
        val open = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        val saved = mutableListOf<JsonElement>()
        var current = false
        backgroundScope.launch {
            refresh.collect(
                subscribe = {
                    liveSubscription(onInterrupted = { current = false }) {
                        Channel<JsonElement>(Channel.UNLIMITED).also { open.send(it) }.receiveAsFlow()
                            .confirmedLinkShell()
                    }
                },
                persist = { saved.add(it) },
                onSynchronized = { current = true },
                loadArchive = { error("Unexpected archive fetch") },
            )
        }
        open.receive()
        val pull = async { refresh.request() }
        val unmarked = Json.parseToJsonElement(
            """{"kind":"snapshot","snapshot":{"snapshotSequence":0,"projects":[],"threads":[]}}""",
        )
        val legacy = open.receive()
        legacy.send(unmarked)
        legacy.close(RpcFailureException("1", "Upstream closed"))
        val sleeping = open.receive()
        assertTrue(saved.isEmpty())
        val fallback = Json.parseToJsonElement(
            """{"kind":"snapshot","cached":true,"snapshot":{"snapshotSequence":40,"projects":[],"threads":[]}}""",
        )
        sleeping.send(fallback)
        sleeping.send(marker)
        val live = open.receive()
        assertEquals(listOf(fallback), saved)
        assertFalse(current)
        assertFalse(pull.isCompleted)
        live.send(unmarked)
        live.send(Json.parseToJsonElement(
            """{"kind":"snapshot","resolvedRepositoryIdentityRoots":[],"snapshot":{"snapshotSequence":99}}""",
        ))
        live.send(marker)
        assertTrue(pull.await())
        assertTrue(current)
        assertEquals(listOf(fallback, unmarked), saved)
        live.close(RpcFailureException("3", "Upstream closed"))
        open.receive()
        assertFalse(current)
    }

    @Test
    fun cachedWindowOnlySeedsAnEmptyConversationWithKnownBounds() {
        assertFalse(cached.canApplyThreadSnapshot(55, "older-page"))
        assertFalse(cached.canApplyThreadSnapshot(40, ""))
        assertFalse(cached.canApplyThreadSnapshot(null, "older-page"))
        assertTrue(cached.canApplyThreadSnapshot(null, null))
        val legacy = Json.parseToJsonElement("""{"kind":"snapshot","cached":true,"snapshotSequence":0}""").jsonObject
        assertFalse(legacy.canApplyThreadSnapshot(null, null))
        val restored = Json.parseToJsonElement(
            """{"kind":"snapshot","snapshotSequence":0,"historyCursor":null,"hasMoreHistory":false}""",
        ).jsonObject
        assertTrue(restored.canApplyThreadSnapshot(55, "older-page"))
    }

    @Test
    fun onlyACompleteActiveSnapshotReconcilesMissingProjectsInItsEnvironment() = runTest {
        fun project(env: String, id: String) = ProjectEntity(env, id, id, "/$id", null, null, null, null, 0)
        val removed = project("server", "removed")
        val kept = project("server", "kept")
        val other = project("other", "removed")
        val rows = mutableSetOf(removed, other)
        val projects = object : ProjectDao {
            override fun observeAll(): Flow<List<ProjectEntity>> = flowOf(rows.toList())
            override suspend fun getById(envId: String, projectId: String) =
                rows.find { it.environmentId == envId && it.projectId == projectId }
            override suspend fun upsertAll(projects: List<ProjectEntity>) = projects.forEach { upsert(it) }
            override suspend fun insertMissing(projects: List<ProjectEntity>) {
                rows.addAll(projects.filter { getById(it.environmentId, it.projectId) == null })
            }
            override suspend fun upsert(project: ProjectEntity) {
                delete(project.environmentId, project.projectId)
                rows.add(project)
            }
            override suspend fun delete(envId: String, projectId: String) {
                rows.remove(getById(envId, projectId))
            }
            override suspend fun deleteByEnvironment(envId: String) {
                rows.removeAll { it.environmentId == envId }
            }
        }
        projects.applyShellProjects("server", listOf(kept), archiveOnly = true, cached = false)
        projects.applyShellProjects("server", listOf(kept.copy(title = "stale")), archiveOnly = false, cached = true)
        assertEquals(setOf(removed, kept, other), rows)
        projects.applyShellProjects("server", listOf(kept), archiveOnly = false, cached = false)
        assertEquals(setOf(kept, other), rows)
        projects.applyShellProjects("server", emptyList(), archiveOnly = false, cached = false)
        assertEquals(setOf(other), rows)
    }
}
