package codes.t3.android.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.transformWhile
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal val JsonObject.isCachedSnapshot: Boolean
    get() = isFallback() || (this["snapshot"] as? JsonObject)?.isFallback() == true ||
        (this["projection"] as? JsonObject)?.let {
            it.isFallback() || (it["thread"] as? JsonObject)?.isFallback() == true
        } == true

internal fun JsonObject.canApplyThreadSnapshot(sequence: Long?, historyCursor: String?): Boolean {
    if (!isCachedSnapshot) return true
    if (sequence != null || historyCursor != null || "historyCursor" !in this) return false
    val cursor = getValue("historyCursor").jsonPrimitive.contentOrNull
    return when (this["hasMoreHistory"]?.jsonPrimitive?.booleanOrNull) {
        true -> !cursor.isNullOrBlank()
        false -> cursor == null
        null -> false
    }
}

// Older hubs could replay a lone unmarked shell chunk and then close. Only a
// subsequent marker or delta confirms that a replacement came from the server.
internal fun Flow<JsonElement>.confirmedLinkShell(): Flow<JsonElement> = flow {
    var pending: JsonObject? = null
    collect { item ->
        val obj = item.jsonObject
        when {
            obj.isCachedSnapshot -> emit(obj)
            obj["kind"]?.jsonPrimitive?.content == "snapshot" -> {
                if ("resolvedRepositoryIdentityRoots" !in obj) pending = obj
            }
            else -> {
                pending?.let { emit(it) }
                pending = null
                emit(obj)
            }
        }
    }
}

internal fun liveSubscription(
    maxBackoffMs: Long = 30_000L,
    onInterrupted: () -> Unit = {},
    subscribe: suspend () -> Flow<JsonElement>,
): Flow<JsonObject> = flow {
    var backoffMs = 500L
    while (true) {
        // Only retry the upstream stream. A failed write must still stop the reader.
        subscribe().catch { error ->
            if (error is CancellationException || error !is Exception) throw error
        }.transformWhile { item ->
            val obj = item.jsonObject
            // Older proxies can follow a cached snapshot with a synthetic sync marker.
            if (!obj.isCachedSnapshot || obj["kind"]?.jsonPrimitive?.content == "snapshot") emit(obj)
            !obj.isCachedSnapshot
        }.collect { obj ->
            emit(obj)
            if (obj["kind"]?.jsonPrimitive?.content == "synchronized") backoffMs = 500L
        }
        onInterrupted()
        delay(backoffMs)
        backoffMs = (backoffMs * 2).coerceAtMost(maxBackoffMs)
    }
}
