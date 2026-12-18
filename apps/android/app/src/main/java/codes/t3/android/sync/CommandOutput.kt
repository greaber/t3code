package codes.t3.android.sync

import codes.t3.android.data.ThreadItemEntity
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3RpcMethods
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// Keep fetched bodies local to the expanded card. Null means unavailable, empty means silent.
internal suspend fun ThreadItemEntity.readCommandOutput(
    call: suspend (String, JsonObject) -> JsonElement,
): String? {
    if (text.isNotBlank() || detailJson == null) return text
    return try {
        val ref = T3AuthClient.DefaultJson.parseToJsonElement(detailJson).jsonObject
        if (ref["outputOmitted"] != JsonPrimitive(true)) return text
        val source = ref["threadId"]?.jsonPrimitive?.contentOrNull ?: threadId
        val id = ref["id"]?.jsonPrimitive?.contentOrNull ?: itemId
        val result = call(T3RpcMethods.GET_TURN_ITEM, buildJsonObject {
            put("threadId", source)
            put("itemId", id)
        }).jsonObject["item"] as? JsonObject ?: return null
        if (result["type"] != JsonPrimitive("command_execution") ||
            result["threadId"] != JsonPrimitive(source) || result["id"] != JsonPrimitive(id)
        ) return null
        result["output"]?.jsonPrimitive?.contentOrNull
    } catch (_: Exception) {
        currentCoroutineContext().ensureActive()
        null
    }
}
