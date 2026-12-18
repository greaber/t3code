package codes.t3.android.sync

import codes.t3.android.data.PendingRequestEntity
import codes.t3.android.data.RequestSummary
import codes.t3.android.protocol.ParsedThreadShell
import codes.t3.android.protocol.T3ProtocolParser
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

internal fun ParsedThreadShell.mergeRequest(sequence: Long, previous: RequestSummary?): RequestSummary {
    if (previous != null && sequence < previous.requestShellSequence) return previous
    val cleared = maxOf(previous?.requestClearedThrough ?: -1, if (hasPendingRequest) -1 else sequence)
    // Even a newer empty runtime snapshot says nothing about a shell-only link or secret.
    if (previous != null && sequence < previous.requestSequence && !previous.pendingRequestUserOnly) {
        if (!pendingRequestUserOnly || previous.hasPendingRequest) {
            return previous.copy(requestShellSequence = sequence, requestClearedThrough = cleared)
        }
    }
    val alreadyCleared = !pendingRequestUserOnly && sequence <= cleared
    return RequestSummary(
        requestSequence = maxOf(sequence, previous?.requestSequence ?: 0),
        pendingRequestId = pendingRequestId.takeUnless { alreadyCleared },
        pendingRequestKind = pendingRequestKind.takeUnless { alreadyCleared },
        pendingRequestUserOnly = pendingRequestUserOnly,
        requestShellSequence = sequence,
        requestClearedThrough = cleared,
    )
}

// A replay or a cached snapshot can deliver the original question after a shell has cleared it.
internal fun RequestSummary.clearedThrough(sequence: Long) = requestClearedThrough >= sequence

internal fun RequestSummary.mergeDetails(
    sequence: Long,
    pending: PendingRequestEntity?,
    changedRequestId: String? = null,
): RequestSummary {
    if (sequence < requestSequence) return this
    if (pendingRequestUserOnly) {
        return if (pending == null) copy(requestSequence = sequence, requestClearedThrough = sequence) else this
    }
    if (changedRequestId != null && pendingRequestId != null && changedRequestId != pendingRequestId) {
        // firstPending ranks approvals ahead of questions. The shell winner may not be cached yet.
        if (pending?.requestId != changedRequestId) return this
        if (pendingRequestKind != "user_input" && pending.kind == "user_input") return this
    }
    return RequestSummary(
        sequence, pending?.requestId, pending?.kind,
        requestShellSequence = requestShellSequence,
        requestClearedThrough = if (pending == null) sequence else requestClearedThrough,
    )
}

internal fun PendingRequestEntity.mergeRequest(
    existing: PendingRequestEntity?,
    fromTurn: Boolean,
    summary: RequestSummary?,
    sequence: Long,
    payload: JsonObject = Json.parseToJsonElement(payloadJson).jsonObject,
): PendingRequestEntity {
    val merged = if (existing == null) this else (if (fromTurn) existing else this).copy(
        status = if (existing.status != "pending" && (fromTurn || kind == "user_input")) existing.status else status,
        title = if (!fromTurn && title == "Approval Required") existing.title else title,
        prompt = prompt ?: existing.prompt,
        reason = reason ?: existing.reason,
        payloadJson = if (kind == "user_input") {
            val previous = runCatching { Json.parseToJsonElement(existing.payloadJson).jsonObject }.getOrNull()
            T3ProtocolParser.questionPayload(payload, previous)
        } else payloadJson,
    )
    return if (summary?.clearedThrough(sequence) == true && merged.status == "pending") {
        merged.copy(status = "resolved")
    } else {
        merged
    }
}
