package codes.t3.android.protocol

import java.time.Instant
import java.util.UUID
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

internal data class WorktreeBase(val ref: String, val startFromOrigin: Boolean)

internal data class ThreadLaunchDraft(
    val envId: String,
    val projectId: String,
    val instanceId: String,
    val model: String,
    val effort: ProviderOptionSelection?,
    val runtimeMode: String,
    val worktreeBase: WorktreeBase?,
    val prompt: String,
    val audio: JsonObject? = null,
)

// A launch can be accepted before its socket reply is lost. The server replays the
// original receipt only when Retry sends the same command and initial message IDs.
internal class ThreadLaunchAttempt {
    private var last: Pair<ThreadLaunchDraft, JsonObject>? = null

    fun prepare(draft: ThreadLaunchDraft): JsonObject {
        last?.let { (previous, command) -> if (previous == draft) return command }
        val command = T3Commands.launchThread(
            projectId = draft.projectId,
            title = draft.prompt.lineSequence().first().take(60),
            instanceId = draft.instanceId,
            model = draft.model,
            effort = draft.effort,
            runtimeMode = draft.runtimeMode,
            worktreeBase = draft.worktreeBase,
            initialPrompt = draft.prompt.ifEmpty { null },
            audio = draft.audio,
        )
        last = draft to command
        return command
    }
}

object T3Commands {
    private val json: Json = T3AuthClient.DefaultJson

    fun newCommandId(): String = "cmd:${UUID.randomUUID()}"
    fun newMessageId(): String = "msg:${UUID.randomUUID()}"
    fun newThreadId(): String = "thread:${UUID.randomUUID()}"
    fun newProjectId(): String = "project:${UUID.randomUUID()}"

    fun createProject(
        projectId: String = newProjectId(),
        title: String,
        workspaceRoot: String,
        createWorkspaceRootIfMissing: Boolean = false,
    ): JsonObject = buildJsonObject {
        put("type", "project.create")
        put("commandId", newCommandId())
        put("projectId", projectId)
        put("title", title.trim())
        put("workspaceRoot", workspaceRoot.trim())
        if (createWorkspaceRootIfMissing) {
            put("createWorkspaceRootIfMissing", true)
        }
        put("defaultModelSelection", JsonNull)
    }

    fun messageDispatch(
        commandId: String,
        threadId: String,
        messageId: String,
        text: String,
        dispatchMode: String,
        targetRunId: String? = null,
        modelSelectionJson: String? = null,
        audio: JsonObject? = null,
        insteadOfAnswering: String? = null,
    ): JsonObject = buildJsonObject {
        put("type", "message.dispatch")
        put("createdBy", "user")
        put("creationSource", "mobile")
        put("commandId", commandId)
        put("threadId", threadId)
        put("messageId", messageId)
        put("text", text)
        put("attachments", buildJsonArray { audio?.let { add(it) } })
        insteadOfAnswering?.let { put("insteadOfAnswering", it) }
        if (!modelSelectionJson.isNullOrBlank()) {
            runCatching { json.parseToJsonElement(modelSelectionJson) }
                .getOrNull()
                ?.let { put("modelSelection", it) }
        }
        put(
            "dispatchMode",
            buildJsonObject {
                when (dispatchMode) {
                    "steer_active" -> {
                        put("type", "steer_active")
                        put("targetRunId", targetRunId ?: "")
                    }
                    "queue_after_active" -> put("type", "queue_after_active")
                    else -> put("type", "start_immediately")
                }
            },
        )
    }

    fun runInterrupt(threadId: String, runId: String): JsonObject = buildJsonObject {
        put("type", "run.interrupt")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("runId", runId)
        put("reason", "Stopped from T3 Android")
    }

    fun queuedRun(threadId: String, runId: String, start: Boolean): JsonObject = buildJsonObject {
        put("type", if (start) "queue.resume" else "queued-run.cancel")
        put("commandId", newCommandId())
        put("threadId", threadId)
        if (!start) put("runId", runId)
    }

    fun respondApproval(
        threadId: String,
        requestId: String,
        decision: String,
        feedback: String? = null,
    ): JsonObject = buildJsonObject {
        put("type", "runtime-request.respond")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("requestId", requestId)
        put("decision", decision)
        if (!feedback.isNullOrBlank()) {
            put("feedback", feedback)
        }
    }

    internal fun userInputAnswers(
        questions: List<UserQuestion>,
        choices: Map<String, List<String>>,
        custom: Map<String, String>,
    ): JsonObject? {
        val result = mutableMapOf<String, JsonElement>()
        for (q in questions) {
            val text = custom[q.id]?.takeIf { q.allowCustomAnswer }
            val selected = choices[q.id].orEmpty()
            result[q.id] = when {
                !text.isNullOrBlank() -> JsonPrimitive(text)
                q.multiSelect && (selected.isNotEmpty() || q.required != true) -> JsonArray(selected.map(::JsonPrimitive))
                selected.isNotEmpty() -> JsonPrimitive(selected.first())
                q.required == false && q.options.isEmpty() -> JsonPrimitive("")
                q.required == false -> continue
                else -> return null
            }
        }
        return JsonObject(result)
    }

    fun dismissUserInput(threadId: String, requestId: String): JsonObject = buildJsonObject {
        put("type", "thread.user-input.dismiss")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("requestId", requestId)
    }

    fun respondUserInput(
        threadId: String,
        requestId: String,
        answers: JsonObject,
        commandId: String = newCommandId(),
    ): JsonObject = buildJsonObject {
        put("type", "runtime-request.respond")
        put("commandId", commandId)
        put("threadId", threadId)
        put("requestId", requestId)
        put("answers", answers)
    }

    fun renameThread(threadId: String, title: String): JsonObject = buildJsonObject {
        put("type", "thread.metadata.update")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("title", title.trim())
    }

    fun pinThread(threadId: String, pin: Boolean, orderKey: String? = null): JsonObject = buildJsonObject {
        put("type", if (pin) "thread.pin" else "thread.unpin")
        put("commandId", newCommandId())
        put("threadId", threadId)
        if (pin && orderKey != null) put("orderKey", orderKey)
    }

    fun reorderActiveThread(threadId: String, orderKey: String): JsonObject = buildJsonObject {
        put("type", "thread.active.reorder")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("orderKey", orderKey)
    }

    fun archiveThread(threadId: String, archive: Boolean): JsonObject = buildJsonObject {
        put("type", if (archive) "thread.archive" else "thread.unarchive")
        put("commandId", newCommandId())
        put("threadId", threadId)
    }

    fun settleThread(threadId: String, settle: Boolean): JsonObject = buildJsonObject {
        put("type", if (settle) "thread.settle" else "thread.unsettle")
        put("commandId", newCommandId())
        put("threadId", threadId)
        if (!settle) {
            put("reason", "user")
        }
    }

    fun undoSettleThread(threadId: String, unsettledAt: Long?): JsonObject {
        val anchor = JsonPrimitive(unsettledAt?.let { Instant.ofEpochMilli(it).toString() })
        return JsonObject(settleThread(threadId, false) + ("restoreUnsettledAt" to anchor))
    }

    fun snoozeThread(threadId: String, until: Long?): JsonObject = buildJsonObject {
        put("type", if (until != null) "thread.snooze" else "thread.unsnooze")
        put("commandId", newCommandId())
        put("threadId", threadId)
        if (until != null) {
            put("snoozedUntil", Instant.ofEpochMilli(until).toString())
        } else {
            put("reason", "user")
        }
    }

    /** Names the suggestion the user saw, so one that replaced it meanwhile stays. */
    fun dismissSuggestion(threadId: String, suggestionId: String): JsonObject = buildJsonObject {
        put("type", "thread.suggestion.dismiss")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("suggestionId", suggestionId)
    }

    /** Takes a line off the thread's card, or brings it back. */
    fun setLineDismissed(threadId: String, line: InboxLine, dismissed: Boolean): JsonObject = buildJsonObject {
        put("type", if (dismissed) "thread.inbox-line.dismiss" else "thread.inbox-line.restore")
        put("commandId", newCommandId())
        put("threadId", threadId)
        putJsonObject("line") {
            put("kind", line.kind.wire)
            put("text", line.text)
        }
    }

    fun visitThread(threadId: String): JsonObject = buildJsonObject {
        put("type", "thread.visit")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("visitedAt", Instant.now().toString())
        put("opened", true)
    }

    fun setModelSelection(
        threadId: String,
        instanceId: String,
        model: String,
        effort: ProviderOptionSelection? = null,
    ): JsonObject = buildJsonObject {
        put("type", "thread.model-selection.set")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("modelSelection", buildModelSelection(instanceId, model, effort))
    }

    fun setRuntimeMode(threadId: String, runtimeMode: String): JsonObject = buildJsonObject {
        put("type", "thread.runtime-mode.set")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("runtimeMode", runtimeMode)
    }

    fun setInteractionMode(threadId: String, interactionMode: String): JsonObject = buildJsonObject {
        put("type", "thread.interaction-mode.set")
        put("commandId", newCommandId())
        put("threadId", threadId)
        put("interactionMode", interactionMode)
    }

    fun buildModelSelection(
        instanceId: String,
        model: String,
        effort: ProviderOptionSelection? = null,
    ): JsonObject = buildJsonObject {
        put("instanceId", instanceId)
        put("model", model)
        if (effort != null) {
            put("options", buildJsonArray {
                add(buildJsonObject {
                    put("id", effort.id)
                    put("value", effort.value)
                })
            })
        }
    }

    internal fun launchThread(
        projectId: String,
        title: String,
        instanceId: String,
        model: String,
        effort: ProviderOptionSelection? = null,
        runtimeMode: String = "full-access",
        interactionMode: String = "default",
        worktreeBase: WorktreeBase? = null,
        initialPrompt: String? = null,
        audio: JsonObject? = null,
    ): JsonObject = buildJsonObject {
        put("commandId", newCommandId())
        // The server claims a pending upload into this thread before creating it.
        if (audio != null) put("threadId", newThreadId())
        put("creationSource", "mobile")
        put("projectId", projectId)
        put("title", title.ifBlank { "New thread" })
        put("generateTitle", title.isBlank())
        put("modelSelection", buildModelSelection(instanceId, model, effort))
        put("runtimeMode", runtimeMode)
        put("interactionMode", interactionMode)
        put(
            "workspaceStrategy",
            if (worktreeBase != null) {
                buildJsonObject {
                    put("type", "worktree")
                    put("baseRef", worktreeBase.ref)
                    put("startFromOrigin", worktreeBase.startFromOrigin)
                }
            } else {
                buildJsonObject { put("type", "root") }
            },
        )
        if (!initialPrompt.isNullOrBlank() || audio != null) {
            put(
                "initialMessage",
                buildJsonObject {
                    put("messageId", newMessageId())
                    put("text", initialPrompt.orEmpty())
                    put("attachments", buildJsonArray { audio?.let { add(it) } })
                },
            )
        }
    }
}
