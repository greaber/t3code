package codes.t3.android.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal class ShellRefresh(private val onSynchronized: () -> Unit = {}) {
    private class Request(val includeArchived: Boolean) {
        val result = CompletableDeferred<Boolean>()
    }

    private val requests = MutableStateFlow<Request?>(null)

    suspend fun request(includeArchived: Boolean = false, wake: () -> Unit = {}): Boolean {
        val next = Request(includeArchived)
        val pending = checkNotNull(requests.updateAndGet { current ->
            current?.takeIf { it.result.isActive } ?: next
        })
        if (pending === next) wake()
        val success = withTimeoutOrNull(12_000L) { pending.result.await() } ?: run {
            pending.result.complete(false)
            false
        }
        // An automatic refresh can already be in progress when the user opens Archived.
        return if (success && includeArchived && !pending.includeArchived) request(true, wake) else success
    }

    fun fail() {
        requests.value?.result?.complete(false)
    }

    suspend fun collect(
        subscribe: suspend () -> Flow<JsonElement>,
        persist: suspend (JsonObject) -> Unit,
        loadArchive: suspend () -> Unit,
    ) {
        // Cancel and join the previous reader before resuming from its last committed cursor.
        // Each marker belongs only to the subscription that produced it.
        requests.collectLatest { request ->
            subscribe().collect { item ->
                val obj = item.jsonObject
                when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
                    "synchronized" -> {
                        onSynchronized()
                        if (request != null && request.result.isActive) {
                            val success = try {
                                if (request.includeArchived) loadArchive()
                                true
                            } catch (_: Exception) {
                                currentCoroutineContext().ensureActive()
                                false
                            }
                            request.result.complete(success)
                        }
                    }
                    // Metadata can arrive ahead of replay and carries a newer, unrelated cursor.
                    "snapshot" -> if ("resolvedRepositoryIdentityRoots" !in obj) persist(obj)
                    else -> persist(obj)
                }
            }
            error("Server ended the thread list subscription")
        }
    }
}
