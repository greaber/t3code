package codes.t3.android.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal class ShellRefresh(private val onTimeout: () -> Unit = {}) {
    private class Request(val includeArchived: Boolean) {
        val result = CompletableDeferred<Boolean>()
        var waiters = 0
    }

    private class Subscription(val request: Request?)
    private val subscriptions = MutableStateFlow(Subscription(null))

    // Replace a stale stream on handoff without losing anyone still waiting
    // for the active pull, including an archive refresh.
    fun reopen() = synchronized(subscriptions) {
        subscriptions.value = Subscription(subscriptions.value.request)
    }

    suspend fun request(includeArchived: Boolean = false, wake: () -> Unit = {}): Boolean {
        val next = Request(includeArchived)
        val pending = synchronized(subscriptions) {
            val request = subscriptions.value.request?.takeIf { it.result.isActive }
                ?: next.also { subscriptions.value = Subscription(it) }
            request.waiters++
            request
        }
        val success = try {
            if (pending === next) wake()
            withTimeoutOrNull(12_000L) { pending.result.await() } ?: run {
                if (pending.result.complete(false)) onTimeout()
                false
            }
        } finally {
            // Leaving Home must neither abandon a pending pull nor cancel a worker sharing it.
            synchronized(subscriptions) {
                if (--pending.waiters == 0) pending.result.complete(false)
            }
        }
        // An automatic refresh can already be in progress when the user opens Archived.
        return if (success && includeArchived && !pending.includeArchived) request(true, wake) else success
    }

    fun fail() {
        subscriptions.value.request?.result?.complete(false)
    }

    suspend fun collect(
        subscribe: suspend () -> Flow<JsonElement>,
        persist: suspend (JsonObject) -> Unit,
        loadArchive: suspend () -> Unit,
        onSynchronized: () -> Unit = {},
    ) {
        // Cancel and join the previous reader before resuming from its last committed cursor.
        // Each marker belongs only to the subscription that produced it.
        subscriptions.collectLatest { subscription ->
            val request = subscription.request
            subscribe().collect { item ->
                val obj = item.jsonObject
                when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
                    "synchronized" -> {
                        if (subscription !== subscriptions.value) return@collect
                        onSynchronized()
                        if (request != null && request.result.isActive) {
                            val success = try {
                                if (request.includeArchived) loadArchive()
                                true
                            } catch (_: Exception) {
                                currentCoroutineContext().ensureActive()
                                false
                            }
                            if (subscription === subscriptions.value) request.result.complete(success)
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
