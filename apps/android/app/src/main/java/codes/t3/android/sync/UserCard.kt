package codes.t3.android.sync

import codes.t3.android.protocol.T3RpcMethods
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class SecretField(
    val name: String,
    val label: String,
    val placeholder: String?,
    val masked: Boolean,
)

internal data class UserCard(
    val threadId: String,
    val id: String,
    val label: String,
    val reason: String,
    val url: String?,
    val file: Boolean,
    val fields: List<SecretField>,
) {
    val isLink get() = fields.isEmpty()

    fun complete(values: Map<String, String>) = !isLink && fields.all { !values[it.name].isNullOrBlank() }

    // Only the live RPC receives these values. A null answer explicitly declines the card.
    suspend fun answer(
        values: Map<String, String>?,
        call: suspend (String, JsonObject) -> JsonElement,
    ): Boolean {
        if (values != null && !complete(values)) return false
        return try {
            val result = call(if (isLink) T3RpcMethods.ANSWER_LINK else T3RpcMethods.ANSWER_SECRET, buildJsonObject {
                put("threadId", threadId)
                put("turnItemId", id)
                put("answer", buildJsonObject {
                    if (values == null) {
                        put("type", "decline")
                    } else {
                        put("type", "save")
                        if (fields.first().name.isEmpty()) put("secret", values.getValue("").trim())
                        else put("values", buildJsonObject {
                            for (field in fields) put(field.name, values.getValue(field.name).trim())
                        })
                    }
                })
            })
            result == JsonNull
        } catch (_: Exception) {
            // Do not surface transport or schema errors. They may echo the submitted values.
            currentCoroutineContext().ensureActive()
            false
        }
    }
}

private fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun parseUserCard(result: JsonObject, threadId: String, id: String): UserCard? {
    val item = result["item"] as? JsonObject ?: return null
    if (result.isFallback() || item.isFallback() || item.string("id") != id ||
        item.string("threadId") != threadId || item.string("status") != "waiting"
    ) return null
    val reason = item.string("reason") ?: return null
    if (item.string("type") == "link_request" && item.string("linkStatus") == "pending") {
        return UserCard(threadId, id, "Link a machine", reason, item.string("url"), false, emptyList())
    }
    if (item.string("type") != "secret_request" || item.string("secretStatus") != "pending" ||
        ("delivery" in item && item.string("delivery") != "file")
    ) return null
    val label = item.string("label")?.takeIf { it.isNotBlank() } ?: return null
    val fields = when (val raw = item["fields"]) {
        null -> listOf(SecretField("", label, item.string("placeholder"), true))
        is JsonArray -> raw.map {
            val field = it as? JsonObject ?: return null
            SecretField(
                field.string("name")?.takeIf(String::isNotBlank) ?: return null,
                field.string("label")?.takeIf(String::isNotBlank) ?: return null,
                field.string("placeholder"),
                field["secret"] != JsonPrimitive(false),
            )
        }
        else -> return null
    }
    if (fields.isEmpty() || fields.distinctBy { it.name }.size != fields.size) return null
    return UserCard(threadId, id, label, reason, item.string("url"), item.string("delivery") == "file", fields)
}

internal class LiveUserCard(
    val card: UserCard,
    private val call: suspend (String, JsonObject) -> JsonElement,
) {
    suspend fun answer(values: Map<String, String>?) = card.answer(values, call)
}
