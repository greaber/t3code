package codes.t3.android.sync

import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3RpcMethods
import codes.t3.android.protocol.WorktreeBase
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

@Serializable
internal data class ProjectFileEntry(val path: String, val kind: String)

@Serializable
internal data class ProjectFileListing(val entries: List<ProjectFileEntry>, val truncated: Boolean)

@Serializable
internal data class ProjectFilePreview(val contents: String, val truncated: Boolean)

@Serializable
internal data class PullRequestCheckItem(val name: String, val status: String, val placeholder: Boolean = false)

@Serializable
internal data class PullRequestInfo(
    val title: String,
    val state: String,
    val headBranch: String,
    val baseBranch: String,
    val checks: List<PullRequestCheckItem>,
    val observedAt: Long? = null,
    @Transient val checksWarning: String? = null,
)

@Serializable
private data class PullRequestChecks(
    val state: String,
    val checks: List<PullRequestCheckItem>,
    val observedAt: Long? = null,
)

@Serializable
private data class Run(val id: String, val status: String)

@Serializable
private data class Checkpoint(val runId: String?, val status: String, val appRunOrdinal: Int?)

@Serializable
private data class RepositoryPatch(val name: String, val relativePath: String, val diff: String)

internal class WorkspaceQueries(private val call: suspend (String, JsonObject) -> JsonElement) {
    private val json = T3AuthClient.DefaultJson

    suspend fun worktreeBase(cwd: String): WorktreeBase {
        val result = call(T3RpcMethods.VCS_LIST_REFS, buildJsonObject {
            put("cwd", cwd)
            put("includeMatchingRemoteRefs", true)
            // The server lists the current branch first, then the local and remote defaults.
            put("limit", 3)
        }).jsonObject
        check(result.getValue("isRepo").jsonPrimitive.boolean) { "This project is not a Git repository." }
        val refs = result.getValue("refs").jsonArray.map { it.jsonObject }
        val defaults = refs.filter { it.getValue("isDefault").jsonPrimitive.boolean }
        val remote = defaults.firstOrNull { it["isRemote"]?.jsonPrimitive?.booleanOrNull == true }
        val base = remote ?: defaults.firstOrNull() ?: refs.firstOrNull { it.getValue("current").jsonPrimitive.boolean }
        val ref = base?.get("name")?.jsonPrimitive?.contentOrNull
        check(!ref.isNullOrBlank()) { "No base branch found. Check out a branch with a commit first." }
        return WorktreeBase(ref, startFromOrigin = remote != null)
    }

    private suspend fun projection(threadId: String): JsonObject {
        val result = call(T3RpcMethods.GET_THREAD_PROJECTION, buildJsonObject { put("threadId", threadId) }).jsonObject
        check(result["cached"]?.jsonPrimitive?.booleanOrNull != true) {
            "The server is offline. Only a cached copy of the thread is available."
        }
        return result
    }

    suspend fun fullThreadDiff(threadId: String): String? {
        val projection = projection(threadId)
        val completed = json.decodeFromJsonElement<List<Run>>(projection.getValue("runs"))
            .mapNotNullTo(mutableSetOf()) { if (it.status == "completed") it.id else null }
        // A non-Git root records "missing" even when tracked repositories have a patch.
        val toTurnCount = json.decodeFromJsonElement<List<Checkpoint>>(projection.getValue("checkpoints"))
            .asSequence()
            .filter { it.runId in completed && (it.status == "ready" || it.status == "missing") }
            .mapNotNull { it.appRunOrdinal }
            .maxOrNull() ?: return null
        val result = call(T3RpcMethods.GET_FULL_THREAD_DIFF, buildJsonObject {
            put("threadId", threadId)
            put("toTurnCount", toTurnCount)
        }).jsonObject
        val root = json.decodeFromJsonElement<String>(result.getValue("diff"))
        val repositories = result["repositories"]?.jsonArray ?: return root
        return buildString {
            append(root)
            for (entry in repositories) {
                val repo = json.decodeFromJsonElement<RepositoryPatch>(entry)
                if (repo.diff.isBlank()) continue
                if (isNotEmpty()) appendLine()
                appendLine("Repository · ${repo.relativePath.ifEmpty { repo.name }}")
                append(repo.diff)
            }
        }
    }

    suspend fun pullRequestInfo(threadId: String, url: String): PullRequestInfo {
        val thread = projection(threadId).getValue("thread").jsonObject
        val link = thread["pullRequests"]?.jsonArray?.firstOrNull {
            it.jsonObject["url"]?.jsonPrimitive?.content == url &&
                it.jsonObject["source"]?.jsonPrimitive?.content != "stack-dismissed"
        }?.jsonObject
        val ref = listOfNotNull(thread["linkedPullRequest"] as? JsonObject, thread["branchPullRequest"] as? JsonObject)
            .firstOrNull { it["url"]?.jsonPrimitive?.content == url }
            ?: link ?: error("This pull request is no longer linked to the thread.")
        val payload = buildJsonObject {
            put("projectId", ref["projectId"] ?: thread.getValue("projectId"))
            put("repository", ref.getValue("repository"))
            put("number", ref.getValue("number").jsonPrimitive.int)
            link?.get("host")?.let { put("host", it) }
            put("allowStale", false)
        }
        val detail = json.decodeFromJsonElement<PullRequestInfo>(call(T3RpcMethods.PULL_REQUESTS_DETAIL, payload))
        val checks = try {
            val response = call(T3RpcMethods.PULL_REQUESTS_CHECKS, payload)
            if (response == JsonNull) null else json.decodeFromJsonElement<PullRequestChecks>(response)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            null
        }
        if (checks == null) return detail.copy(checksWarning = "Couldn’t verify the latest CI checks.")
        if (checks.observedAt != null && detail.observedAt != null && checks.observedAt < detail.observedAt) {
            return detail.copy(checksWarning = "The CI update was older than the pull request details.")
        }
        return detail.copy(
            state = if (detail.state == "merged") "merged" else checks.state,
            checks = checks.checks,
            observedAt = checks.observedAt ?: detail.observedAt,
        )
    }

    suspend fun listProjectFiles(cwd: String): ProjectFileListing =
        json.decodeFromJsonElement(call(T3RpcMethods.PROJECTS_LIST_ENTRIES, buildJsonObject { put("cwd", cwd) }))

    suspend fun readProjectFile(cwd: String, relativePath: String): ProjectFilePreview =
        json.decodeFromJsonElement(call(T3RpcMethods.PROJECTS_READ_FILE, buildJsonObject {
            put("cwd", cwd)
            put("relativePath", relativePath)
        }))
}
