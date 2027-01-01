package codes.t3.android.protocol

import codes.t3.android.data.SidebarInfo
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

object T3RpcMethods {
    const val SUBSCRIBE_SERVER_CONFIG = "subscribeServerConfig"
    const val SERVER_GET_CONFIG = "server.getConfig"
    const val SERVER_REFRESH_PROVIDERS = "server.refreshProviders"
    const val SUBSCRIBE_SHELL = "orchestration.subscribeShell"
    const val SUBSCRIBE_THREAD = "orchestration.subscribeThread"
    const val SYNC_THREADS = "orchestration.syncThreads"
    const val GET_TURN_ITEM = "orchestration.getTurnItem"
    const val ANSWER_SECRET = "secrets.answerRequest"
    const val DISPATCH_COMMAND = "orchestration.dispatchCommand"
    const val LAUNCH_THREAD = "orchestration.launchThread"
    const val CREATE_UPLOAD_URL = "attachments.createUploadUrl"
    const val DELETE_ATTACHMENT = "attachments.delete"
    const val GET_FULL_THREAD_DIFF = "orchestration.getFullThreadDiff"
    const val GET_THREAD_PROJECTION = "orchestration.getThreadProjection"
    const val VCS_LIST_REFS = "vcs.listRefs"
    const val GET_THREAD_FAMILY = "orchestration.getThreadFamily"
    const val GET_ARCHIVED_SHELL_SNAPSHOT = "orchestration.getArchivedShellSnapshot"
    const val PROJECTS_MUTATE = "projects.mutate"
    const val PROJECTS_LIST_ENTRIES = "projects.listEntries"
    const val PROJECTS_READ_FILE = "projects.readFile"
    const val FILESYSTEM_BROWSE = "filesystem.browse"
    const val PULL_REQUESTS_DETAIL = "pullRequests.detail"
    const val PULL_REQUESTS_CHECKS = "pullRequests.checks"
    const val THREAD_HANDOFF_RESUME_FROM_MIRROR = "threadHandoff.resumeFromMirror"
    const val CLUSTER_MIRROR_SEARCH = "clusterMirror.search"
}

@Serializable
data class ProviderSkillOption(
    val name: String,
    val displayName: String? = null,
    val description: String? = null,
    val shortDescription: String? = null,
    val enabled: Boolean = true,
    val userInvocable: Boolean = true,
    val scope: String? = null,
    val path: String? = null,
)

@Serializable
data class ProviderSlashCommandOption(
    val name: String,
    val description: String? = null,
    val inputHint: String? = null,
)

@Serializable
data class ProviderEffortChoice(val id: String, val label: String)

data class ProviderOptionSelection(val id: String, val value: String)

@Serializable
data class ProviderReasoningEffort(
    val id: String,
    val choices: List<ProviderEffortChoice>,
    val defaultValue: String? = null,
) {
    val initialValue: String?
        get() = choices.firstOrNull { it.id == "xhigh" }?.id ?: defaultValue
}

@Serializable
data class ProviderModelOption(
    val slug: String,
    val name: String,
    val shortName: String? = null,
    val isDefault: Boolean = false,
    val effortValues: List<String> = emptyList(),
    val reasoningEffort: ProviderReasoningEffort? = null,
    val supportsAudioInput: Boolean = false,
)

@Serializable
data class ProviderOption(
    val instanceId: String,
    val driver: String,
    val label: String,
    val state: String,
    val models: List<ProviderModelOption> = emptyList(),
    val skills: List<ProviderSkillOption> = emptyList(),
    val slashCommands: List<ProviderSlashCommandOption> = emptyList(),
) {
    fun reasoningEffortFor(model: ProviderModelOption): ProviderReasoningEffort? {
        model.reasoningEffort?.let { return it }
        if (model.effortValues.isEmpty()) return null
        return ProviderReasoningEffort(
            id = if (driver == "codex") "reasoningEffort" else "effort",
            choices = model.effortValues.map { value ->
                ProviderEffortChoice(value, if (value == "xhigh") "Extra High" else value)
            },
        )
    }
}

data class WorkspaceCatalog(
    val skills: List<ProviderSkillOption> = emptyList(),
    val slashCommands: List<ProviderSlashCommandOption> = emptyList(),
    val slashCommandsPending: Boolean = false,
)

data class FilesystemBrowseEntry(
    val name: String,
    val fullPath: String,
)

data class FilesystemBrowseResult(
    val parentPath: String,
    val entries: List<FilesystemBrowseEntry>,
)

@Serializable
data class UserQuestionOption(
    val label: String,
    val description: String = "",
    val value: String? = null,
)

@Serializable
data class UserQuestion(
    val id: String,
    val header: String,
    val question: String,
    val options: List<UserQuestionOption> = emptyList(),
    val multiSelect: Boolean = false,
    val allowCustomAnswer: Boolean = true,
    val required: Boolean? = null,
    val initialAnswer: String? = null,
)

@Serializable
data class ParsedApprovalOption(
    val decision: String,
    val label: String,
    val warning: String? = null,
)

data class ParsedProject(
    val projectId: String,
    val title: String,
    val workspaceRoot: String,
    val defaultModelInstanceId: String?,
    val defaultModel: String?,
    val pinnedAt: Long?,
    val archivedAt: Long?,
    val updatedAt: Long,
)

data class ParsedThreadShell(
    val threadId: String,
    val projectId: String,
    val title: String,
    val status: String,
    val branch: String?,
    val worktreePath: String?,
    val providerInstanceId: String,
    val model: String,
    val modelOptionsJson: String?,
    val runtimeMode: String,
    val interactionMode: String,
    val activeRunId: String?,
    val latestVisibleMessageText: String?,
    val latestVisibleMessageRole: String?,
    val hasPendingRequest: Boolean,
    val pendingRequestKind: String?,
    val pendingRequestId: String?,
    val hasActionablePlan: Boolean,
    val pinnedAt: Long?,
    val archivedAt: Long?,
    val settledOverride: String?,
    val settledAt: Long?,
    val linkedPrUrl: String?,
    val linkedPrNumber: Int?,
    val linkedPrState: String?,
    val isSubagent: Boolean,
    val updatedAt: Long,
    val createdAt: Long,
    val lastVisitedAt: Long?,
    val deletedAt: Long?,
    val sidebar: SidebarInfo,
)

@Serializable
data class RecordingTranscript(val attachmentId: String, val label: String?, val text: String)

data class ParsedTurnItem(
    val itemId: String,
    val ordinal: Int,
    val type: String,
    val role: String,
    val title: String?,
    val text: String,
    val detailJson: String?,
    val streaming: Boolean,
    val status: String?,
    val createdAt: Long,
    val updatedAt: Long,
    val recordingTranscripts: List<RecordingTranscript>? = null,
)

data class ParsedRuntimeRequest(
    val requestId: String,
    val kind: String,
    val title: String,
    val prompt: String?,
    val reason: String?,
    val payloadJson: String,
    val status: String,
    val createdAt: Long,
)

data class ParsedThreadProjection(
    val threadId: String,
    val snapshotSequence: Long,
    val title: String,
    val status: String?,
    val activeRunId: String?,
    val items: List<ParsedTurnItem>,
    val requests: List<ParsedRuntimeRequest>,
)

internal data class ThreadRuntime(val status: String, val activeRunId: String?) {
    val interruptTargetRunId get() = activeRunId?.takeIf { status in activeStatuses && it.isNotBlank() }
    val steerTargetRunId get() = interruptTargetRunId?.takeIf { status == "running" }
    val isLive get() = status in activeStatuses || status == "queued"

    inline fun after(run: ParsedRun, hasQueue: () -> Boolean): ThreadRuntime = when {
        run.status in activeStatuses -> ThreadRuntime(run.status, run.id)
        status in activeStatuses && activeRunId != run.id &&
            (activeRunId != null || run.status == "queued" || run.cancelledBeforeStart) -> this
        (run.status == "queued" && !run.held) || hasQueue() -> ThreadRuntime("queued", null)
        run.held -> ThreadRuntime(if (status == "failed") "failed" else "idle", null)
        else -> ThreadRuntime(run.status, null)
    }

    companion object {
        val activeStatuses = setOf("preparing", "starting", "running", "waiting")
    }
}

internal data class ParsedRun(
    val id: String,
    val status: String,
    val userMessageId: String?,
    val ordinal: Int,
    val queuePosition: Int,
    val started: Boolean,
    val queueHeld: Boolean = false,
) {
    val held get() = status == "queued" && queueHeld
    val promptStatus get() = if (held) "held" else "queued"
    val cancelledBeforeStart get() = status == "cancelled" && !started
}

object T3ProtocolParser {
    private val json: Json = T3AuthClient.DefaultJson
    private val reasoningOptionIds = setOf(
        "reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort",
        "thinking_level", "thought_level", "thinking",
    )

    fun parseIsoToEpochMs(raw: String?): Long {
        if (raw.isNullOrBlank()) return 0L
        return runCatching { Instant.parse(raw).toEpochMilli() }.getOrDefault(0L)
    }

    fun parseIsoToEpochMsOrNull(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        return runCatching { Instant.parse(raw).toEpochMilli() }.getOrNull()
    }

    fun parseProvidersFromConfig(configObj: JsonObject): List<ProviderOption> {
        val providersArr = configObj["providers"] as? JsonArray ?: return emptyList()
        return providersArr.mapNotNull { elem ->
            val p = elem as? JsonObject ?: return@mapNotNull null
            val instanceId = p["instanceId"]?.jsonPrimitive?.contentOrNull
                ?: p["provider"]?.jsonPrimitive?.contentOrNull
                ?: return@mapNotNull null
            val driver = p["driver"]?.jsonPrimitive?.contentOrNull
                ?: p["provider"]?.jsonPrimitive?.contentOrNull
                ?: instanceId
            val label = p["label"]?.jsonPrimitive?.contentOrNull
                ?: p["displayName"]?.jsonPrimitive?.contentOrNull
                ?: driver.replaceFirstChar { it.uppercase() }
            val state = p["status"]?.jsonPrimitive?.contentOrNull
                ?: p["state"]?.jsonPrimitive?.contentOrNull
                ?: "ready"
            val modelsArr = p["models"] as? JsonArray ?: JsonArray(emptyList())
            val models = modelsArr.mapNotNull { mElem ->
                val m = mElem as? JsonObject ?: return@mapNotNull null
                val slug = m["slug"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
                val name = m["name"]?.jsonPrimitive?.contentOrNull ?: slug
                val shortName = m["shortName"]?.jsonPrimitive?.contentOrNull
                val isDefault = m["isDefault"]?.jsonPrimitive?.booleanOrNull == true
                val capabilities = m["capabilities"] as? JsonObject
                ProviderModelOption(
                    slug = slug,
                    name = name,
                    shortName = shortName,
                    isDefault = isDefault,
                    effortValues = extractEffortValues(capabilities),
                    reasoningEffort = parseReasoningEffort(capabilities),
                    supportsAudioInput = m["supportsAudioInput"] == JsonPrimitive(true),
                )
            }
            val skills = parseSkills(p["skills"] as? JsonArray)
            val slashCommands = parseSlashCommands(p["slashCommands"] as? JsonArray)
            ProviderOption(
                instanceId = instanceId,
                driver = driver,
                label = label,
                state = state,
                models = models,
                skills = skills,
                slashCommands = slashCommands,
            )
        }
    }

    fun parseSkills(skillsArr: JsonArray?): List<ProviderSkillOption> {
        if (skillsArr == null) return emptyList()
        return skillsArr.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val name = obj["name"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: return@mapNotNull null
            ProviderSkillOption(
                name = name,
                displayName = obj["displayName"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                description = obj["description"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                shortDescription = obj["shortDescription"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                enabled = obj["enabled"]?.jsonPrimitive?.booleanOrNull ?: true,
                userInvocable = obj["userInvocable"]?.jsonPrimitive?.booleanOrNull ?: true,
                scope = obj["scope"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                path = obj["path"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            )
        }
    }

    fun parseSlashCommands(commandsArr: JsonArray?): List<ProviderSlashCommandOption> {
        if (commandsArr == null) return emptyList()
        return commandsArr.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val name = obj["name"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: return@mapNotNull null
            val inputHint = (obj["input"] as? JsonObject)?.get("hint")?.jsonPrimitive?.contentOrNull
                ?.trim()?.takeIf { it.isNotEmpty() }
            ProviderSlashCommandOption(
                name = name,
                description = obj["description"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                inputHint = inputHint,
            )
        }
    }

    fun parseWorkspaceCatalogFromRefresh(
        resultObj: JsonObject,
        instanceId: String?,
        cwd: String?,
    ): WorkspaceCatalog {
        val providersArr = resultObj["providers"] as? JsonArray ?: return WorkspaceCatalog()
        val providerObj = providersArr
            .mapNotNull { it as? JsonObject }
            .firstOrNull { obj ->
                if (instanceId.isNullOrBlank()) true
                else {
                    obj["instanceId"]?.jsonPrimitive?.contentOrNull == instanceId ||
                        obj["provider"]?.jsonPrimitive?.contentOrNull == instanceId
                }
            }
            ?: providersArr.firstOrNull() as? JsonObject
            ?: return WorkspaceCatalog()

        val machineSkills = parseSkills(providerObj["skills"] as? JsonArray)
        val machineCommands = parseSlashCommands(providerObj["slashCommands"] as? JsonArray)

        val snapshots = (providerObj["workspaceSnapshots"] as? JsonArray)
            ?.mapNotNull { it as? JsonObject }
            .orEmpty()
        val snapshot = if (!cwd.isNullOrBlank()) {
            snapshots.firstOrNull { it["cwd"]?.jsonPrimitive?.contentOrNull == cwd }
                ?: snapshots.firstOrNull()
        } else {
            snapshots.firstOrNull()
        }

        if (snapshot == null) {
            return WorkspaceCatalog(
                skills = machineSkills,
                slashCommands = machineCommands,
            )
        }

        val workspaceSkills = parseSkills(snapshot["skills"] as? JsonArray)
        val workspaceCommands = parseSlashCommands(snapshot["slashCommands"] as? JsonArray)
        val pending = snapshot["slashCommandsPending"]?.jsonPrimitive?.booleanOrNull == true

        val mergedSkills = LinkedHashMap<String, ProviderSkillOption>()
        for (skill in machineSkills) {
            mergedSkills[skill.name.lowercase()] = skill
        }
        for (skill in workspaceSkills) {
            mergedSkills[skill.name.lowercase()] = skill
        }

        val mergedCommands = LinkedHashMap<String, ProviderSlashCommandOption>()
        for (cmd in machineCommands) {
            mergedCommands[cmd.name.lowercase()] = cmd
        }
        for (cmd in workspaceCommands) {
            mergedCommands[cmd.name.lowercase()] = cmd
        }

        return WorkspaceCatalog(
            skills = mergedSkills.values.toList(),
            slashCommands = mergedCommands.values.toList(),
            slashCommandsPending = pending,
        )
    }

    fun parseFilesystemBrowseResult(obj: JsonObject): FilesystemBrowseResult {
        val parentPath = obj["parentPath"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val entriesArr = obj["entries"] as? JsonArray ?: JsonArray(emptyList())
        val entries = entriesArr.mapNotNull { elem ->
            val entryObj = elem as? JsonObject ?: return@mapNotNull null
            val name = entryObj["name"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val fullPath = entryObj["fullPath"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            FilesystemBrowseEntry(name = name, fullPath = fullPath)
        }
        return FilesystemBrowseResult(parentPath = parentPath, entries = entries)
    }

    private fun parseReasoningEffort(capabilities: JsonObject?): ProviderReasoningEffort? {
        val descriptors = capabilities?.get("optionDescriptors") as? JsonArray ?: return null
        for (descriptor in descriptors.filterIsInstance<JsonObject>()) {
            if (descriptor["type"]?.jsonPrimitive?.contentOrNull != "select") continue
            val id = descriptor["id"]?.jsonPrimitive?.contentOrNull ?: continue
            if (id !in reasoningOptionIds && descriptor["role"]?.jsonPrimitive?.contentOrNull != "reasoning") continue
            val promptInjected = (descriptor["promptInjectedValues"] as? JsonArray)
                .orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull }.toSet()
            val options = (descriptor["options"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            val choices = options.mapNotNull { option ->
                val value = option["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
                if (value in promptInjected || value == "t3:default") return@mapNotNull null
                ProviderEffortChoice(value, option["label"]?.jsonPrimitive?.contentOrNull ?: value)
            }
            if (choices.isEmpty()) continue
            val defaultValue = descriptor["currentValue"]?.jsonPrimitive?.contentOrNull
                ?: options.firstOrNull { it["isDefault"]?.jsonPrimitive?.booleanOrNull == true }
                    ?.get("id")?.jsonPrimitive?.contentOrNull
            return ProviderReasoningEffort(id, choices, defaultValue?.takeIf { value ->
                choices.any { it.id == value }
            })
        }
        return null
    }

    private fun extractEffortValues(capabilities: JsonObject?): List<String> {
        if (capabilities == null) return emptyList()
        val effortLevels = capabilities["reasoningEffortLevels"] as? JsonArray
            ?: capabilities["effortLevels"] as? JsonArray
            ?: return emptyList()
        return effortLevels.mapNotNull { entry ->
            when (entry) {
                is JsonObject -> entry["value"]?.jsonPrimitive?.contentOrNull
                else -> entry.jsonPrimitive.contentOrNull
            }
        }
    }

    fun parseProject(obj: JsonObject): ParsedProject? {
        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
        val title = obj["title"]?.jsonPrimitive?.contentOrNull ?: id
        val workspaceRoot = obj["workspaceRoot"]?.jsonPrimitive?.contentOrNull ?: ""
        val defaultSelection = obj["defaultModelSelection"] as? JsonObject
        val defaultInstanceId = defaultSelection?.get("instanceId")?.jsonPrimitive?.contentOrNull
            ?: defaultSelection?.get("provider")?.jsonPrimitive?.contentOrNull
        val defaultModel = defaultSelection?.get("model")?.jsonPrimitive?.contentOrNull
        return ParsedProject(
            projectId = id,
            title = title,
            workspaceRoot = workspaceRoot,
            defaultModelInstanceId = defaultInstanceId,
            defaultModel = defaultModel,
            pinnedAt = parseIsoToEpochMsOrNull(obj["pinnedAt"]?.jsonPrimitive?.contentOrNull),
            archivedAt = parseIsoToEpochMsOrNull(obj["archivedAt"]?.jsonPrimitive?.contentOrNull),
            updatedAt = parseIsoToEpochMs(obj["updatedAt"]?.jsonPrimitive?.contentOrNull),
        )
    }

    internal fun canDiscussSuggestion(obj: JsonObject, threadId: String): Boolean {
        if (obj["id"]?.jsonPrimitive?.contentOrNull != threadId) return false
        val state = (obj["handoff"] as? JsonObject)?.get("state")?.jsonPrimitive?.contentOrNull
        if (state == "departing" || state == "departed") return false
        val shell = parseThreadShell(obj) ?: return false
        return shell.archivedAt == null && shell.deletedAt == null
    }

    fun parseThreadShell(obj: JsonObject, forcedArchived: Boolean = false): ParsedThreadShell? {
        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
        val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull ?: ""
        val title = obj["title"]?.jsonPrimitive?.contentOrNull?.ifBlank { "Untitled thread" }
            ?: "Untitled thread"
        // Shell status describes the newest run, which can be a follow-up to the active one.
        val status = obj["activityRunStatus"]?.jsonPrimitive?.contentOrNull
            ?: obj["status"]?.jsonPrimitive?.contentOrNull ?: "idle"
        val modelSelection = obj["modelSelection"] as? JsonObject
        val providerInstanceId = obj["providerInstanceId"]?.jsonPrimitive?.contentOrNull
            ?: modelSelection?.get("instanceId")?.jsonPrimitive?.contentOrNull
            ?: modelSelection?.get("provider")?.jsonPrimitive?.contentOrNull
            ?: ""
        val model = modelSelection?.get("model")?.jsonPrimitive?.contentOrNull ?: ""
        val modelOptionsJson = modelSelection?.get("options")?.toString()
        val latestMsg = obj["latestVisibleMessage"] as? JsonObject
        val pendingReq = obj["pendingRuntimeRequest"] as? JsonObject

        val prObj = (obj["linkedPullRequest"] as? JsonObject)
            ?: (obj["branchPullRequest"] as? JsonObject)
            ?: (obj["pullRequests"] as? JsonArray)?.firstOrNull() as? JsonObject

        val prUrl = prObj?.get("url")?.jsonPrimitive?.contentOrNull
        val prNumber = prObj?.get("number")?.jsonPrimitive?.intOrNull
        val prState = prObj?.get("state")?.jsonPrimitive?.contentOrNull
            ?: (prObj?.get("snapshot") as? JsonObject)?.get("state")?.jsonPrimitive?.contentOrNull

        val updatedAt = parseIsoToEpochMs(obj["updatedAt"]?.jsonPrimitive?.contentOrNull)
        val archivedAtRaw = parseIsoToEpochMsOrNull(obj["archivedAt"]?.jsonPrimitive?.contentOrNull)
        val lineageObj = obj["lineage"] as? JsonObject
        val isSubagent = lineageObj?.get("relationshipToParent")?.jsonPrimitive?.contentOrNull == "subagent" ||
            lineageObj?.get("sideChat")?.jsonPrimitive?.booleanOrNull == true ||
            lineageObj?.get("workflowStep")?.jsonPrimitive?.booleanOrNull == true

        return ParsedThreadShell(
            threadId = id,
            projectId = projectId,
            title = title,
            status = status,
            branch = obj["branch"]?.jsonPrimitive?.contentOrNull,
            worktreePath = obj["worktreePath"]?.jsonPrimitive?.contentOrNull,
            providerInstanceId = providerInstanceId,
            model = model,
            modelOptionsJson = modelOptionsJson,
            runtimeMode = obj["runtimeMode"]?.jsonPrimitive?.contentOrNull ?: "auto",
            interactionMode = obj["interactionMode"]?.jsonPrimitive?.contentOrNull ?: "default",
            activeRunId = obj["activeRunId"]?.jsonPrimitive?.contentOrNull
                ?.takeIf { status in ThreadRuntime.activeStatuses },
            latestVisibleMessageText = latestMsg?.get("text")?.jsonPrimitive?.contentOrNull,
            latestVisibleMessageRole = latestMsg?.get("role")?.jsonPrimitive?.contentOrNull,
            hasPendingRequest = pendingReq != null,
            pendingRequestKind = if (pendingReq?.get("userOnly")?.jsonPrimitive?.booleanOrNull == true) {
                "user_only"
            } else pendingReq?.get("kind")?.jsonPrimitive?.contentOrNull,
            pendingRequestId = pendingReq?.get("id")?.jsonPrimitive?.contentOrNull,
            hasActionablePlan = obj["hasActionableProposedPlan"]?.jsonPrimitive?.booleanOrNull == true,
            pinnedAt = parseIsoToEpochMsOrNull(obj["pinnedAt"]?.jsonPrimitive?.contentOrNull),
            archivedAt = archivedAtRaw ?: if (forcedArchived) (updatedAt.takeIf { it > 0L } ?: 1L) else null,
            settledOverride = obj["settledOverride"]?.jsonPrimitive?.contentOrNull,
            settledAt = parseIsoToEpochMsOrNull(obj["settledAt"]?.jsonPrimitive?.contentOrNull),
            linkedPrUrl = prUrl,
            linkedPrNumber = prNumber,
            linkedPrState = prState,
            isSubagent = isSubagent,
            updatedAt = updatedAt,
            createdAt = parseIsoToEpochMs(obj["createdAt"]?.jsonPrimitive?.contentOrNull),
            lastVisitedAt = parseIsoToEpochMsOrNull(obj["lastVisitedAt"]?.jsonPrimitive?.contentOrNull),
            deletedAt = parseIsoToEpochMsOrNull(obj["deletedAt"]?.jsonPrimitive?.contentOrNull),
            sidebar = parseSidebar(obj, status, updatedAt, isSubagent),
        )
    }

    private fun parseSidebar(obj: JsonObject, status: String, updatedAt: Long, child: Boolean): SidebarInfo {
        fun JsonObject.string(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull
        fun time(key: String) = parseIsoToEpochMsOrNull(obj.string(key))
        val requested = time("latestRunRequestedAt")
        val completed = if ("latestRunCompletedAt" in obj) time("latestRunCompletedAt")
            else updatedAt.takeIf { status !in ThreadRuntime.activeStatuses && status != "queued" }
        val lineage = obj["lineage"] as? JsonObject
        val parent = obj["delegatedFrom"] as? JsonObject
        val moved = (obj["handoff"] as? JsonObject)?.takeIf { it.string("state") == "departed" }
        val pending = obj["pendingRuntimeRequest"] as? JsonObject
        val tasks = (obj["pendingBackgroundTasks"] as? JsonArray).orEmpty()
        val held = tasks.filterIsInstance<JsonObject>().filter { task ->
            task["awaited"] == JsonPrimitive(true) || task.string("kind") in setOf("subagent", "background_task")
        }
        fun JsonObject.watchesPullRequest() = string("taskId")?.startsWith("pull-request-watch:") == true
        val (agents, others) = held.partition { it.string("kind") == "subagent" }
        val (watches, commands) = others.partition { it.watchesPullRequest() }
        val runtime = when {
            held.isNotEmpty() && status != "failed" -> "idle"
            "status" !in obj -> null
            obj["latestRunId"] == JsonNull || status == "idle" && "latestRunId" !in obj -> "ready"
            else -> status
        }
        return SidebarInfo(
            pinOrderKey = obj.string("pinOrderKey"),
            activeOrderKey = obj.string("activeOrderKey"),
            unsettledAt = time("unsettledAt"),
            requestedAt = requested,
            completedAt = completed,
            sentAt = if ("latestUserAuthoredMessageAt" in obj) time("latestUserAuthoredMessageAt") else requested,
            activityAt = listOfNotNull(time("latestUserMessageAt"), requested, time("latestRunStartedAt"), completed).maxOrNull(),
            snoozedAt = time("snoozedAt"),
            snoozedUntil = time("snoozedUntil"),
            questionAt = parseIsoToEpochMsOrNull(pending?.string("createdAt")),
            questions = pending?.lines("questions"),
            parentEnvironmentId = parent?.string("environmentId"),
            parentThreadId = if (child) lineage?.string("parentThreadId") else parent?.string("threadId"),
            continuedEnvironmentId = moved?.string("environmentId"),
            continuedThreadId = moved?.string("threadId"),
            sidebarStatus = runtime,
            childRunLive = when {
                child && obj.string("creationSource") == "provider" -> false
                "activityRunStatus" in obj -> obj.string("activityRunStatus") != null
                else -> status in ThreadRuntime.activeStatuses
            },
            sideChat = lineage?.get("sideChat") == JsonPrimitive(true),
            hasGuestRequest = ((obj["pendingGuestMessageCount"] as? JsonPrimitive)?.intOrNull ?: 0) > 0,
            blockedOnThreadWait = obj["blockedOnThreadWait"] == JsonPrimitive(true),
            hasError = obj.string("lastError") != null,
            quietStop = obj["latestRunStopRequested"] == JsonPrimitive(true) ||
                obj["latestRunUsageLimitContinuation"] == JsonPrimitive(true) && obj.string("lastErrorClass") == "usage_limit" ||
                obj["latestRunBackgroundWake"] == JsonPrimitive(true) && tasks.any { task ->
                    task is JsonObject && task.string("kind") == "monitor" && !task.watchesPullRequest()
                },
            suggestionJson = (obj["suggestion"] as? JsonObject)?.toString(),
            inboxStatus = (obj["inboxStatus"] as? JsonObject)?.let(::parseInboxStatus),
            heldWork = if (held.isEmpty()) null else HeldWork(
                agents.size, watches.size, commands.map { it.string("description").orEmpty().trim() },
            ),
            answeredAt = time("latestUserAuthoredRunCompletedAt"),
            lastOpenedAt = if ("lastVisitedAt" !in obj) null else {
                // Without an open, the visit is only the mark that tells read from unread, which nobody made.
                val opened = ((obj["opens"] as? JsonObject)?.get("openedAt") as? JsonPrimitive)?.doubleOrNull?.toLong()
                // Staying on a thread moves only the visit.
                if (opened == null) 0L else maxOf(opened, time("lastVisitedAt") ?: 0L)
            },
        )
    }

    private fun text(value: JsonElement?) = (value as? JsonPrimitive)?.contentOrNull
    private fun JsonObject.lines(key: String) = (get(key) as? JsonArray)?.mapNotNull(::text)

    private fun parseInboxStatus(status: JsonObject): InboxStatus? {
        return InboxStatus(
            asks = status.lines("asks") ?: return null,
            waitingFor = (status["waitingFor"] as? JsonArray ?: return null).mapNotNull { row ->
                val wait = row as? JsonObject
                InboxStatus.Wait(text(wait?.get("what")) ?: return@mapNotNull null, parseIsoToEpochMs(text(wait?.get("until"))))
            },
            followUps = status.lines("followUps") ?: return null,
            askedAt = parseIsoToEpochMsOrNull(text(status["askedAt"])),
        )
    }

    internal fun parseRun(obj: JsonObject, fallbackOrdinal: Int = 0): ParsedRun? {
        val ordinal = obj["ordinal"]?.jsonPrimitive?.intOrNull ?: fallbackOrdinal
        return ParsedRun(
            id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null,
            status = obj["status"]?.jsonPrimitive?.contentOrNull ?: return null,
            userMessageId = obj["userMessageId"]?.jsonPrimitive?.contentOrNull,
            ordinal = ordinal,
            queuePosition = obj["queuePosition"]?.jsonPrimitive?.intOrNull ?: ordinal,
            started = obj["startedAt"]?.jsonPrimitive?.contentOrNull != null,
            queueHeld = obj["queueHeld"]?.jsonPrimitive?.booleanOrNull == true,
        )
    }

    fun parseThreadProjection(
        projectionObj: JsonObject,
        snapshotSequence: Long,
    ): ParsedThreadProjection? {
        val threadObj = projectionObj["thread"] as? JsonObject ?: return null
        val threadId = threadObj["id"]?.jsonPrimitive?.contentOrNull ?: return null
        val title = threadObj["title"]?.jsonPrimitive?.contentOrNull ?: "Untitled thread"

        val messages = (projectionObj["messages"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
        val messageTextById = buildMap<String, String> {
            for (msg in messages) {
                val id = msg["id"]?.jsonPrimitive?.contentOrNull ?: continue
                put(id, msg["text"]?.jsonPrimitive?.contentOrNull.orEmpty())
            }
        }

        val runs = (projectionObj["runs"] as? JsonArray).orEmpty().mapIndexedNotNull { idx, elem ->
            (elem as? JsonObject)?.let { parseRun(it, idx) }
        }
        val active = runs.asSequence().filter { it.status in ThreadRuntime.activeStatuses }.maxByOrNull { it.ordinal }
        val queued = runs.filter { it.status == "queued" }.sortedWith(compareBy({ it.queuePosition }, { it.ordinal }))
        val latest = runs.asSequence().filterNot { it.cancelledBeforeStart || it.held }.maxByOrNull { it.ordinal }
        val deferred = runs.mapNotNullTo(HashSet()) {
            if (it.status == "queued" || it.cancelledBeforeStart) it.id else null
        }

        // Prefer visibleTurnItems (ordered projected timeline), fallback to turnItems, then messages.
        val visibleItems = projectionObj["visibleTurnItems"] as? JsonArray
        val rawTurnItems = projectionObj["turnItems"] as? JsonArray
        val turns = when {
            visibleItems != null && visibleItems.isNotEmpty() -> {
                visibleItems.mapIndexedNotNull { idx, elem ->
                    val wrapper = elem as? JsonObject ?: return@mapIndexedNotNull null
                    parseProjectedItem(wrapper, idx, visibleItems.size, messageTextById)
                }
            }
            rawTurnItems != null && rawTurnItems.isNotEmpty() -> {
                rawTurnItems.mapIndexedNotNull { idx, elem ->
                    val item = elem as? JsonObject ?: return@mapIndexedNotNull null
                    parseTurnItem(item, idx, messageTextById)
                }
            }
            else -> {
                messages.mapIndexedNotNull { idx, msg ->
                    if (msg["runId"]?.jsonPrimitive?.contentOrNull in deferred) return@mapIndexedNotNull null
                    parseMessageAsTurnItem(msg, idx)
                }
            }
        }
        // Queuing normally creates only a message. Requeued steers may also retain a pending turn.
        val parsedItems = if (deferred.isEmpty()) turns else turns.filterNot {
            it.type == "user_message" && it.status == "pending" && it.detailJson in deferred
        }
        val items = if (queued.isEmpty()) parsedItems else {
            val represented = parsedItems.mapTo(HashSet()) { it.itemId }
            val messageById = messages.associateBy { it["id"]?.jsonPrimitive?.contentOrNull }
            parsedItems + queued.mapNotNull { run ->
                val id = run.userMessageId ?: return@mapNotNull null
                val message = messageById[id] ?: return@mapNotNull null
                if (message["role"] != JsonPrimitive("user") || message["runId"] != JsonPrimitive(run.id) ||
                    !represented.add("msg:$id")
                ) return@mapNotNull null
                parseMessageAsTurnItem(message, run.queuePosition)?.copy(status = run.promptStatus)
            }
        }

        return ParsedThreadProjection(
            threadId = threadId,
            snapshotSequence = snapshotSequence,
            title = title,
            status = active?.status ?: when {
                queued.isEmpty() -> latest?.status ?: runs.lastOrNull()?.status ?: "idle"
                queued.all { it.held } -> if (latest?.status == "failed") "failed" else "idle"
                else -> "queued"
            },
            activeRunId = active?.id,
            items = items,
            requests = parseRuntimeRequests(projectionObj),
        )
    }

    internal fun parseHistoryPage(page: JsonObject): List<ParsedTurnItem> {
        val rows = page.getValue("items").jsonArray
        return rows.mapIndexed { index, row ->
            requireNotNull(parseProjectedItem(row.jsonObject, index, rows.size, emptyMap()))
        }
    }

    private fun parseProjectedItem(
        row: JsonObject,
        index: Int,
        count: Int,
        messages: Map<String, String>,
    ): ParsedTurnItem? {
        val item = parseTurnItem(row["item"] as? JsonObject ?: row, index, messages) ?: return null
        if (row["visibility"]?.jsonPrimitive?.contentOrNull != "inherited") return item
        // Fork ancestors have independent item IDs and ordinals. Keep the projected prefix
        // in server order below zero, reserving nonnegative ordinals for live local events.
        val source = row.getValue("sourceThreadId").jsonPrimitive.content
        val id = row.getValue("sourceItemId").jsonPrimitive.content
        val detail = if (item.type == "command_execution" && item.detailJson != null) {
            commandOutputRef(source, id)
        } else item.detailJson
        return item.copy(itemId = "inherited:${source.length}:$source:$id", ordinal = index - count, detailJson = detail)
    }

    private fun commandOutputRef(threadId: String?, id: String) = buildJsonObject {
        put("outputOmitted", true)
        if (threadId != null) put("threadId", threadId)
        put("id", id)
    }.toString()

    private fun userMessageTitle(obj: JsonObject, files: List<AudioFile> = audioFiles(obj)): String? {
        val audio = when (files.size) {
            0 -> null
            1 -> "Audio · ${files.single().name}"
            else -> "Audio · ${files.size} files"
        }
        if (obj["createdBy"] != JsonPrimitive("agent") || obj["scheduledTaskId"] != null) return audio
        val linked = obj["linkedSender"] as? JsonObject
        val sender = when {
            obj["creationSource"] == JsonPrimitive("server") -> "T3 Code"
            else -> linked?.get("title")?.jsonPrimitive?.contentOrNull?.trim()
                ?.takeIf { it.isNotEmpty() }?.let { "Agent · $it" } ?: "Agent"
        }
        return if (audio == null) sender else "$sender · $audio"
    }

    private data class AudioFile(val id: String?, val name: String)

    private fun audioFiles(obj: JsonObject): List<AudioFile> {
        val files = obj["attachments"] as? JsonArray ?: return emptyList()
        return files.mapNotNull { element ->
            val item = element as? JsonObject ?: return@mapNotNull null
            if (item["type"] != JsonPrimitive("file")) return@mapNotNull null
            val name = (item["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val mimeType = (item["mimeType"] as? JsonPrimitive)?.contentOrNull
            if (!name.endsWith(".wav", ignoreCase = true) &&
                mimeType?.startsWith("audio/", ignoreCase = true) != true
            ) {
                return@mapNotNull null
            }
            AudioFile((item["id"] as? JsonPrimitive)?.contentOrNull, name.take(255))
        }
    }

    private fun recordingTranscripts(obj: JsonObject, files: List<AudioFile>): List<RecordingTranscript>? {
        val clips = obj["recordingTranscripts"] as? JsonArray ?: return null
        val byId = clips.mapNotNull { clip ->
            val entry = clip as? JsonObject ?: return@mapNotNull null
            val id = (entry["attachmentId"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val text = (entry["text"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            if (text.isBlank()) return@mapNotNull null
            id to text
        }.toMap()
        return files.mapIndexedNotNull { index, file ->
            val id = file.id ?: return@mapIndexedNotNull null
            val text = byId[id] ?: return@mapIndexedNotNull null
            val label = if (files.size > 1) "${index + 1}. ${file.name}" else null
            RecordingTranscript(id, label, text)
        }.ifEmpty { null }
    }

    // WireProjection compacts successful send_to_user outputs across providers. OpenCode
    // also returns these through execute. Tool input alone never confirms delivery.
    private val t3ToolPrefix = Regex("""(?i)(?:mcp[-_]{1,2})?t3[-_ ]?code(?:__|[-_.:/ ])""")
    private val t3Namespace = Regex("""(?i)t3(?:[-_]code[-_]direct|[-_]?code)(?:[.:/]|\s*·\s*)""")
    private val t3Servers = setOf("t3-code", "t3_code", "t3code", "t3-code-direct", "t3_code_direct")
    private val completedSuffix = Regex("""(?i)\s+completed?$""")

    private fun sentMessage(toolName: String, output: JsonObject?): String? {
        val text = output?.get("sentMessage") as? JsonPrimitive ?: return null
        if (!text.isString || text.content.length > 4000 || text.content.isBlank()) return null
        if (output["isError"] == JsonPrimitive(true)) return null
        if (toolName == "execute") return text.content
        val name = toolName.trim().replace(completedSuffix, "")
        if (!name.endsWith("send_to_user")) return null
        val prefix = name.removeSuffix("send_to_user").lowercase()
        val known = when {
            prefix.startsWith("mcp__") && prefix.endsWith("__") ->
                prefix.removePrefix("mcp__").removeSuffix("__") in t3Servers
            prefix.startsWith("t3-code-") && prefix.endsWith("_") -> true
            else -> prefix.isEmpty() || t3Namespace.matches(prefix) || t3ToolPrefix.matches(prefix)
        }
        return text.content.takeIf { known }
    }

    fun parseTurnItem(
        obj: JsonObject,
        fallbackOrdinal: Int,
        messageTextById: Map<String, String> = emptyMap(),
    ): ParsedTurnItem? {
        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
        val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: "unknown"
        val ordinal = obj["ordinal"]?.jsonPrimitive?.intOrNull ?: fallbackOrdinal
        val createdAt = parseIsoToEpochMs(obj["createdAt"]?.jsonPrimitive?.contentOrNull)
        val updatedAt = parseIsoToEpochMs(obj["updatedAt"]?.jsonPrimitive?.contentOrNull)
            .takeIf { it > 0L } ?: createdAt
        val status = obj["status"]?.jsonPrimitive?.contentOrNull
        val streaming = obj["streaming"]?.jsonPrimitive?.booleanOrNull == true

        return when (type) {
            "user_message" -> {
                val msgId = obj["messageId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    .ifEmpty { msgId?.let { messageTextById[it] }.orEmpty() }
                val audio = audioFiles(obj)
                ParsedTurnItem(
                    // Match message.updated and the queued send even if the server gives
                    // the turn item a different ID.
                    itemId = msgId?.let { "msg:$it" } ?: id,
                    ordinal = ordinal,
                    type = type,
                    role = "user",
                    title = userMessageTitle(obj, audio),
                    recordingTranscripts = recordingTranscripts(obj, audio),
                    text = text,
                    detailJson = obj["runId"]?.jsonPrimitive?.contentOrNull,
                    streaming = false,
                    status = status ?: "completed",
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "assistant_message" -> {
                val msgId = obj["messageId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    .ifEmpty { if (status == "cancelled") "" else msgId?.let { messageTextById[it] }.orEmpty() }
                ParsedTurnItem(
                    itemId = msgId?.let { "msg:$it" } ?: id,
                    ordinal = ordinal,
                    type = type,
                    role = "assistant",
                    title = if (obj["delivery"] == JsonPrimitive("async")) "async"
                        else obj["phase"]?.jsonPrimitive?.contentOrNull,
                    text = text,
                    detailJson = null,
                    streaming = streaming,
                    status = status ?: if (streaming) "running" else "completed",
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "reasoning" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "assistant",
                title = "Thinking",
                text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = null,
                streaming = streaming,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "proposed_plan" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "assistant",
                title = "Proposed Plan",
                text = obj["markdown"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = null,
                streaming = streaming,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "command_execution" -> {
                val cmd = obj["input"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val out = obj["output"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val exitCode = obj["exitCode"]?.jsonPrimitive?.intOrNull
                val title = if (exitCode != null) "$ $cmd (exit $exitCode)" else "$ $cmd"
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "tool",
                    title = title,
                    text = out,
                    detailJson = if (obj["outputOmitted"] == JsonPrimitive(true)) {
                        commandOutputRef(obj["threadId"]?.jsonPrimitive?.contentOrNull, id)
                    } else null,
                    streaming = status == "running" || status == "in_progress",
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "file_change" -> {
                val fileName = obj["fileName"]?.jsonPrimitive?.contentOrNull ?: "File change"
                val add = obj["additions"]?.jsonPrimitive?.intOrNull ?: 0
                val del = obj["deletions"]?.jsonPrimitive?.intOrNull ?: 0
                val summary = if (add > 0 || del > 0) "+$add -$del" else ""
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "tool",
                    title = fileName,
                    text = obj["diffStr"]?.jsonPrimitive?.contentOrNull ?: summary,
                    detailJson = obj.toString(),
                    streaming = false,
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "file_search" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "tool",
                title = "Search: ${obj["pattern"]?.jsonPrimitive?.contentOrNull.orEmpty()}",
                text = "${(obj["results"] as? JsonArray)?.size ?: 0} matches",
                detailJson = null,
                streaming = false,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "web_search" -> {
                val patterns = (obj["patterns"] as? JsonArray)
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull }
                    ?.joinToString(", ")
                    .orEmpty()
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "tool",
                    title = "Web search: $patterns",
                    text = "${(obj["results"] as? JsonArray)?.size ?: 0} results",
                    detailJson = null,
                    streaming = false,
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "dynamic_tool" -> {
                val toolName = obj["toolName"]?.jsonPrimitive?.contentOrNull ?: "Tool"
                if (status == "completed") {
                    sentMessage(toolName, obj["output"] as? JsonObject)?.let { text ->
                        return ParsedTurnItem(
                            itemId = id,
                            ordinal = ordinal,
                            type = "assistant_message",
                            role = "assistant",
                            title = null,
                            text = text,
                            detailJson = null,
                            streaming = false,
                            status = status,
                            createdAt = createdAt,
                            updatedAt = updatedAt,
                        )
                    }
                }
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "tool",
                    title = toolName,
                    text = obj["output"]?.toString()?.take(1200)
                        ?: obj["input"]?.toString()?.take(400)
                        ?: "",
                    detailJson = null,
                    streaming = status == "running" || status == "in_progress",
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "subagent" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "tool",
                title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                    ?.let { "Subagent · $it" } ?: "Subagent (${obj["driver"]?.jsonPrimitive?.contentOrNull ?: "agent"})",
                text = obj["result"]?.jsonPrimitive?.contentOrNull
                    ?: obj["progress"]?.jsonPrimitive?.contentOrNull
                    ?: obj["prompt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = obj["childThreadId"]?.jsonPrimitive?.contentOrNull,
                streaming = status == "running" || status == "in_progress",
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "approval_request" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "system",
                title = if (status in setOf("completed", "cancelled", "failed")) "Approval resolved"
                    else "Approval requested (${obj["requestKind"]?.jsonPrimitive?.contentOrNull ?: "action"})",
                text = obj["prompt"]?.jsonPrimitive?.contentOrNull
                    ?: obj["reason"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = obj.toString(),
                streaming = false,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "user_input_request" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "system",
                title = questionTitle(status),
                text = questionHistory(obj),
                detailJson = obj.toString(),
                streaming = false,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "error" -> {
                val failure = obj["failure"] as? JsonObject
                val msg = failure?.get("message")?.jsonPrimitive?.contentOrNull
                    ?: failure?.get("detail")?.jsonPrimitive?.contentOrNull
                    ?: "Provider error"
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "system",
                    title = "Error",
                    text = msg,
                    detailJson = null,
                    streaming = false,
                    status = "failed",
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "notification" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "system",
                title = obj["summary"]?.jsonPrimitive?.contentOrNull,
                text = obj["detail"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = null,
                streaming = false,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "system_notice", "run_interrupt_request", "run_interrupt_result", "compaction" -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "system",
                title = when (type) {
                    "system_notice" -> "Notice"
                    "compaction" -> "Compaction"
                    else -> "Interrupted"
                },
                text = obj[if (type == "compaction") "summary" else "message"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                detailJson = when (type) {
                    "run_interrupt_request", "compaction" -> obj["runId"]?.jsonPrimitive?.contentOrNull
                    "system_notice" -> (obj["suggestionHistory"] as? JsonObject)?.toString()
                    else -> null
                },
                streaming = false,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
            "checkpoint" -> {
                val filesCount = (obj["files"] as? JsonArray)?.size ?: 0
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "system",
                    title = "Checkpoint",
                    text = "$filesCount file(s) changed",
                    detailJson = null,
                    streaming = false,
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "todo_list" -> {
                val steps = (obj["steps"] as? JsonArray)?.mapNotNull { step ->
                    val s = step as? JsonObject ?: return@mapNotNull null
                    val mark = when (s["status"]?.jsonPrimitive?.contentOrNull) {
                        "completed" -> "[x]"
                        "running" -> "[~]"
                        else -> "[ ]"
                    }
                    "$mark ${s["text"]?.jsonPrimitive?.contentOrNull.orEmpty()}"
                }?.joinToString("\n").orEmpty()
                ParsedTurnItem(
                    itemId = id,
                    ordinal = ordinal,
                    type = type,
                    role = "assistant",
                    title = "Tasks",
                    text = steps,
                    detailJson = null,
                    streaming = false,
                    status = status,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                )
            }
            "secret_request", "link_request" -> {
                val secret = type == "secret_request"
                val outcome = obj[if (secret) "secretStatus" else "linkStatus"]?.jsonPrimitive?.contentOrNull
                val label = if (secret) obj["label"]?.jsonPrimitive?.contentOrNull ?: "Secret request" else "Machine link"
                ParsedTurnItem(
                    itemId = id, ordinal = ordinal, type = type, role = "system",
                    title = when (outcome) {
                        "saved", "declined", "cancelled", "linked", "failed" -> "$label · $outcome"
                        else -> label
                    },
                    text = "", detailJson = null, streaming = false, status = status,
                    createdAt = createdAt, updatedAt = updatedAt,
                )
            }
            else -> ParsedTurnItem(
                itemId = id,
                ordinal = ordinal,
                type = type,
                role = "system",
                title = type.replace('_', ' ').replaceFirstChar { it.uppercase() },
                text = obj["text"]?.jsonPrimitive?.contentOrNull
                    ?: obj["message"]?.jsonPrimitive?.contentOrNull
                    ?: obj["summary"]?.jsonPrimitive?.contentOrNull
                    ?: "",
                detailJson = null,
                streaming = streaming,
                status = status,
                createdAt = createdAt,
                updatedAt = updatedAt,
            )
        }
    }

    fun parseMessageAsTurnItem(obj: JsonObject, fallbackOrdinal: Int): ParsedTurnItem? {
        // A notification's message is the prompt sent to the agent. Its turn item is user-facing.
        if (obj["notification"] is JsonObject || obj["delegatedCompletion"] is JsonObject ||
            obj["idleCompaction"] is JsonObject || obj["workflowScript"] == JsonPrimitive(true)
        ) return null
        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
        val role = obj["role"]?.jsonPrimitive?.contentOrNull ?: "assistant"
        val createdAt = parseIsoToEpochMs(obj["createdAt"]?.jsonPrimitive?.contentOrNull)
        val updatedAt = parseIsoToEpochMs(obj["updatedAt"]?.jsonPrimitive?.contentOrNull)
            .takeIf { it > 0L } ?: createdAt
        return ParsedTurnItem(
            itemId = "msg:$id",
            ordinal = fallbackOrdinal,
            type = if (role == "user") "user_message" else "assistant_message",
            role = role,
            title = if (role == "user") userMessageTitle(obj) else null,
            text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            detailJson = if (role == "user") obj["runId"]?.jsonPrimitive?.contentOrNull else null,
            streaming = obj["streaming"]?.jsonPrimitive?.booleanOrNull == true,
            status = null,
            createdAt = createdAt,
            updatedAt = updatedAt,
        )
    }

    internal fun parseRuntimeRequests(projectionObj: JsonObject): List<ParsedRuntimeRequest> {
        val requestItemById = buildMap<String, JsonObject> {
            fun collectFrom(arr: JsonArray?) {
                if (arr == null) return
                for (elem in arr) {
                    val wrapper = elem as? JsonObject ?: continue
                    val item = (wrapper["item"] as? JsonObject) ?: wrapper
                    val reqId = item["requestId"]?.jsonPrimitive?.contentOrNull ?: continue
                    put(reqId, item)
                }
            }
            collectFrom(projectionObj["turnItems"] as? JsonArray)
            collectFrom(projectionObj["visibleTurnItems"] as? JsonArray)
        }

        val requestsArr = projectionObj["runtimeRequests"] as? JsonArray ?: JsonArray(emptyList())
        return requestsArr.mapNotNull { elem ->
            val r = elem as? JsonObject ?: return@mapNotNull null
            val reqId = r["id"]?.jsonPrimitive?.contentOrNull
            parseRuntimeRequest(r, reqId?.let { requestItemById[it] })
        }
    }

    fun parseRuntimeRequest(
        obj: JsonObject,
        linkedItem: JsonObject? = null,
    ): ParsedRuntimeRequest? {
        // The timeline item and its runtime request have different IDs. Replies and
        // resolution events use the request ID, while the questions live on the item.
        val isTurn = obj["type"]?.jsonPrimitive?.contentOrNull in setOf("user_input_request", "approval_request")
        val id = if (isTurn) {
            obj["requestId"]?.jsonPrimitive?.contentOrNull ?: return null
        } else {
            obj["id"]?.jsonPrimitive?.contentOrNull ?: obj["requestId"]?.jsonPrimitive?.contentOrNull ?: return null
        }
        val rawKind = obj["kind"]?.jsonPrimitive?.contentOrNull
            ?: when (obj["type"]?.jsonPrimitive?.contentOrNull) {
                "user_input_request" -> "user_input"
                "approval_request" -> obj["requestKind"]?.jsonPrimitive?.contentOrNull ?: "approval"
                else -> "approval"
            }
        val rawStatus = obj["status"]?.jsonPrimitive?.contentOrNull ?: "pending"
        val status = when {
            rawStatus == "waiting" -> "pending"
            !isTurn -> rawStatus
            rawStatus == "running" -> "pending"
            rawStatus in setOf("completed", "failed", "cancelled", "interrupted") -> "resolved"
            else -> rawStatus
        }
        val createdAt = parseIsoToEpochMs(
            obj["createdAt"]?.jsonPrimitive?.contentOrNull
                ?: linkedItem?.get("createdAt")?.jsonPrimitive?.contentOrNull,
        )
        val prompt = linkedItem?.get("prompt")?.jsonPrimitive?.contentOrNull
            ?: linkedItem?.get("detail")?.jsonPrimitive?.contentOrNull
            ?: obj["prompt"]?.jsonPrimitive?.contentOrNull
            ?: obj["detail"]?.jsonPrimitive?.contentOrNull
            ?: linkedItem?.get("command")?.jsonPrimitive?.contentOrNull
            ?: obj["command"]?.jsonPrimitive?.contentOrNull
        val reason = linkedItem?.get("reason")?.jsonPrimitive?.contentOrNull
            ?: obj["reason"]?.jsonPrimitive?.contentOrNull
        val requestKind = linkedItem?.get("requestKind")?.jsonPrimitive?.contentOrNull
            ?: obj["requestKind"]?.jsonPrimitive?.contentOrNull
            ?: rawKind.takeIf { it != "approval" && it != "user_input" }
        val title = when (rawKind) {
            "user_input" -> "Agent Question"
            else -> requestKind
                ?.replace('-', ' ')
                ?.replace('_', ' ')
                ?.let { "Approve $it" }
                ?: "Approval Required"
        }
        val effectivePayload = if (rawKind == "user_input") {
            questionPayload(obj, linkedItem)
        } else {
            approvalPayload(obj, linkedItem)
        }
        return ParsedRuntimeRequest(
            requestId = id,
            kind = rawKind,
            title = title,
            prompt = prompt,
            reason = reason,
            payloadJson = effectivePayload,
            status = status,
            createdAt = createdAt,
        )
    }

    // The runtime envelope has the request ID, but only the turn item carries the allowed decisions.
    internal fun approvalPayload(latest: JsonObject, previous: JsonObject?): String = when {
        latest["type"]?.jsonPrimitive?.contentOrNull == "approval_request" -> latest
        previous?.get("type")?.jsonPrimitive?.contentOrNull == "approval_request" -> previous
        else -> latest
    }.toString()

    internal fun approvalOptions(payloadJson: String): List<ParsedApprovalOption> {
        val item = runCatching { Json.parseToJsonElement(payloadJson) as? JsonObject }.getOrNull()
            ?: return emptyList()
        if (item["type"] != JsonPrimitive("approval_request")) return emptyList()
        if ("options" !in item) return listOf(
            ParsedApprovalOption("cancel", "Cancel"),
            ParsedApprovalOption("decline", "Decline"),
            ParsedApprovalOption("acceptForSession", "Always allow this session"),
            ParsedApprovalOption("accept", "Approve"),
        )
        return (item["options"] as? JsonArray).orEmpty().mapNotNull { raw ->
            val option = raw as? JsonObject ?: return@mapNotNull null
            val decision = (option["decision"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            if (decision !in setOf("accept", "acceptAlways", "acceptForSession", "decline", "cancel")) {
                return@mapNotNull null
            }
            val label = (option["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: return@mapNotNull null
            ParsedApprovalOption(decision, label, (option["warning"] as? JsonPrimitive)?.contentOrNull)
        }
    }

    private fun questionHistory(item: JsonObject): String {
        val response = item["questionAnswer"] as? JsonObject
        val answers = if (item["status"] == JsonPrimitive("completed") && response?.get("requestId") == item["requestId"]) {
            response?.get("answers") as? JsonObject
        } else null
        return (item["questions"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().mapNotNull { question ->
            val prompt = (question["question"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
            val key = (question["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull prompt
            val value = answers?.get(key) ?: return@mapNotNull prompt
            val values = if (value is JsonArray) value else listOf(value)
            val options = (question["options"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            val labels = values.filterIsInstance<JsonPrimitive>().mapNotNull { raw ->
                val option = options.firstOrNull { it["value"] == raw }
                (option?.get("label") as? JsonPrimitive)?.contentOrNull ?: raw.contentOrNull?.takeIf { it.isNotBlank() }
            }
            if (labels.isEmpty()) prompt else "$prompt\n${labels.joinToString(", ")}"
        }.joinToString("\n")
    }

    internal fun questionTitle(status: String?) = when (status) {
        "completed" -> "Question answered"
        "cancelled" -> "Question closed"
        else -> "Question"
    }

    // The form and the server's permission to dismiss it can arrive in either order.
    internal fun questionPayload(latest: JsonObject, previous: JsonObject?): String {
        val item = when {
            latest["questions"] is JsonArray -> latest
            previous?.get("questions") is JsonArray -> previous
            else -> latest
        }
        // Kept whole: a stored payload is parsed again when a newer one merges into it, and only the
        // server's own last word, not the absence of one, may take a permission back.
        val capability = (latest["responseCapability"] ?: previous?.get("responseCapability")) as? JsonObject
        val message = JsonPrimitive("message")
        val granted = buildMap {
            if (capability?.get("type") == message || previous?.get("responseMode") == message) {
                put("responseMode", message)
            }
            capability?.let { put("responseCapability", it) }
        }
        return JsonObject(item + granted).toString()
    }

    /** The agent went on after asking and gets the answer as a message. */
    internal fun isMessageQuestion(payloadJson: String): Boolean =
        questionField(payloadJson, "responseMode") == JsonPrimitive("message")

    /** The agent waits for an answer, but the question can also close without one. */
    internal fun isDismissibleBlockingQuestion(payloadJson: String): Boolean =
        !isMessageQuestion(payloadJson) &&
            (questionField(payloadJson, "responseCapability") as? JsonObject)?.get("dismissible") == JsonPrimitive(true)

    internal fun canDismissQuestion(payloadJson: String): Boolean =
        isMessageQuestion(payloadJson) || isDismissibleBlockingQuestion(payloadJson)

    private fun questionField(payloadJson: String, name: String): JsonElement? =
        runCatching { json.parseToJsonElement(payloadJson).jsonObject[name] }.getOrNull()

    internal fun requestItemId(payloadJson: String): String? = runCatching {
        val item = json.parseToJsonElement(payloadJson).jsonObject
        item["id"]?.jsonPrimitive?.contentOrNull?.takeIf {
            item["questions"] is JsonArray || item["type"] == JsonPrimitive("approval_request")
        }
    }.getOrNull()

    fun parseQuestionsFromPayload(payloadJson: String): List<UserQuestion> {
        val obj = runCatching { json.parseToJsonElement(payloadJson).jsonObject }.getOrNull()
            ?: return emptyList()
        val questionsArr = obj["questions"] as? JsonArray ?: return emptyList()
        return questionsArr.mapNotNull { qElem ->
            val q = qElem as? JsonObject ?: return@mapNotNull null
            val id = q["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val header = q["header"]?.jsonPrimitive?.contentOrNull ?: ""
            val question = q["question"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val options = (q["options"] as? JsonArray)?.mapNotNull { oElem ->
                val o = oElem as? JsonObject ?: return@mapNotNull null
                val label = o["label"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
                UserQuestionOption(
                    label = label,
                    description = o["description"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    value = o["value"]?.jsonPrimitive?.contentOrNull,
                )
            } ?: emptyList()
            UserQuestion(
                id = id,
                header = header,
                question = question,
                options = options,
                multiSelect = q["multiSelect"]?.jsonPrimitive?.booleanOrNull == true,
                allowCustomAnswer = q["allowCustomAnswer"]?.jsonPrimitive?.booleanOrNull != false,
                required = q["required"]?.jsonPrimitive?.booleanOrNull,
                initialAnswer = q["initialAnswer"]?.jsonPrimitive?.contentOrNull,
            )
        }
    }
}
