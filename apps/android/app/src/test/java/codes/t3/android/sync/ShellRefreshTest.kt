package codes.t3.android.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellRefreshTest {
    private val marker = Json.parseToJsonElement("""{"kind":"synchronized"}""")
    private val delta = Json.parseToJsonElement("""{"kind":"thread.removed","sequence":42,"threadId":"t"}""")

    private suspend fun Channel<Channel<JsonElement>>.open() =
        Channel<JsonElement>(Channel.UNLIMITED).also { send(it) }.receiveAsFlow()

    @Test
    fun aPullNeedsItsOwnMarkerAfterTheLastWriteAndSharesItWithConcurrentPulls() = runTest {
        val refresh = ShellRefresh()
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        val writeStarted = CompletableDeferred<Unit>()
        val commit = CompletableDeferred<Unit>()
        backgroundScope.launch {
            refresh.collect(
                subscribe = { subscriptions.open() },
                persist = {
                    assertEquals(delta, it)
                    writeStarted.complete(Unit)
                    commit.await()
                },
                loadArchive = { error("Unexpected archive fetch") },
            )
        }
        val original = subscriptions.receive()
        val first = async { refresh.request() }
        val second = async { refresh.request() }
        val resumed = subscriptions.receive()
        original.trySend(marker)
        resumed.send(Json.parseToJsonElement(
            """{"kind":"snapshot","snapshot":{"snapshotSequence":99},"resolvedRepositoryIdentityRoots":["/p"]}""",
        ))
        resumed.send(delta)
        resumed.send(marker)
        writeStarted.await()
        assertFalse(first.isCompleted)
        assertFalse(second.isCompleted)
        commit.complete(Unit)
        assertTrue(first.await())
        assertTrue(second.await())
        val unchanged = async { refresh.request() }
        subscriptions.receive().send(marker)
        assertTrue(unchanged.await())
        assertTrue(subscriptions.tryReceive().isFailure)
    }

    @Test
    fun aNetworkHandoffReopensTheStreamAndPreservesAPendingArchivePull() = runTest {
        val refresh = ShellRefresh()
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        var loads = 0
        backgroundScope.launch {
            refresh.collect(
                subscribe = { subscriptions.open() },
                persist = {},
                loadArchive = { loads++ },
            )
        }
        subscriptions.receive()
        val pull = async { refresh.request(includeArchived = true) }
        val old = subscriptions.receive()
        refresh.reopen()
        old.trySend(marker)
        val fresh = subscriptions.receive()
        assertFalse(pull.isCompleted)
        assertEquals(0, loads)
        fresh.send(marker)
        assertTrue(pull.await())
        assertEquals(1, loads)
    }

    @Test
    fun aFailedWriteStopsTheStreamBeforeAnAlreadyQueuedMarker() = runTest {
        val refresh = ShellRefresh()
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        val collector = backgroundScope.async {
            try {
                refresh.collect(
                    subscribe = { subscriptions.open() },
                    persist = { error("Disk full") },
                    loadArchive = { error("Unexpected archive fetch") },
                    onSynchronized = { throw AssertionError("Acknowledged a failed write") },
                )
            } catch (failure: IllegalStateException) {
                refresh.fail()
                assertEquals("Disk full", failure.message)
            }
        }
        subscriptions.receive()
        val pull = async { refresh.request() }
        val stream = subscriptions.receive()
        stream.send(delta)
        stream.send(marker)
        collector.await()
        assertFalse(pull.await())
    }

    @Test
    fun openingArchivedDuringAnAutomaticRefreshWaitsForArchivePersistence() = runTest {
        val refresh = ShellRefresh()
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        val loaded = CompletableDeferred<Unit>()
        val commit = CompletableDeferred<Unit>()
        backgroundScope.launch {
            refresh.collect(
                subscribe = { subscriptions.open() },
                persist = { error("Unexpected data") },
                loadArchive = {
                    loaded.complete(Unit)
                    commit.await()
                },
            )
        }
        subscriptions.receive()
        val automatic = async { refresh.request() }
        val early = subscriptions.receive()
        val archive = async { refresh.request(includeArchived = true) }
        early.send(marker)
        assertTrue(automatic.await())
        subscriptions.receive().send(marker)
        loaded.await()
        assertFalse(archive.isCompleted)
        commit.complete(Unit)
        assertTrue(archive.await())
    }

    @Test
    fun leavingTheScreenRetiresOnlyAnUnobservedRequest() = runTest {
        val refresh = ShellRefresh()
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        backgroundScope.launch {
            refresh.collect(
                subscribe = { subscriptions.open() },
                persist = { error("Unexpected data") },
                loadArchive = { error("Unexpected archive fetch") },
            )
        }
        subscriptions.receive()
        val abandoned = async { refresh.request() }
        val original = subscriptions.receive()
        abandoned.cancelAndJoin()
        val retry = async { refresh.request() }
        val worker = async { refresh.request() }
        val resumed = withTimeout(1_000L) { subscriptions.receive() }
        original.trySend(marker)
        retry.cancelAndJoin()
        assertFalse(worker.isCompleted)
        resumed.send(marker)
        assertTrue(worker.await())
        assertTrue(subscriptions.tryReceive().isFailure)
    }

    @Test
    fun timeoutAndDisconnectCannotSatisfyTheNextPull() = runTest {
        var probes = 0
        val refresh = ShellRefresh { probes++ }
        val subscriptions = Channel<Channel<JsonElement>>(Channel.UNLIMITED)
        backgroundScope.launch {
            refresh.collect(
                subscribe = { subscriptions.open() },
                persist = { error("Unexpected data") },
                loadArchive = { error("Archive unavailable") },
            )
        }
        subscriptions.receive()
        val stalled = async { refresh.request() }
        val concurrent = async { refresh.request() }
        val late = subscriptions.receive()
        assertFalse(stalled.await())
        assertFalse(concurrent.await())
        assertEquals(1, probes)
        val disconnected = async { refresh.request() }
        subscriptions.receive()
        late.trySend(marker)
        refresh.fail()
        assertFalse(disconnected.await())
        val archive = async { refresh.request(includeArchived = true) }
        subscriptions.receive().send(marker)
        assertFalse(archive.await())
        val recovered = async { refresh.request() }
        subscriptions.receive().send(marker)
        assertTrue(recovered.await())
        assertEquals(1, probes)
    }
}
