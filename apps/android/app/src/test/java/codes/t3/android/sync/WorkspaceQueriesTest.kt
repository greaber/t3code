package codes.t3.android.sync

import codes.t3.android.protocol.WorktreeBase
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceQueriesTest {
    @Test
    fun worktreeUsesTheProjectsRemoteDefaultOrLocalCheckoutWhenThereIsNoDefault() = runTest {
        val local = """{"name":"release","current":true,"isDefault":false}"""
        val remote = """{"name":"upstream/stable","isRemote":true,"current":false,"isDefault":true}"""
        fun refs(entries: String) = WorkspaceQueries { method, payload ->
            assertEquals("vcs.listRefs", method)
            assertEquals(JsonPrimitive("/selected"), payload["cwd"])
            Json.parseToJsonElement("""{"isRepo":true,"refs":[$entries]}""")
        }
        assertEquals(WorktreeBase("upstream/stable", true), refs("$local,$remote").worktreeBase("/selected"))
        assertEquals(WorktreeBase("release", false), refs(local).worktreeBase("/selected"))
        assertTrue(runCatching { refs("").worktreeBase("/selected") }.isFailure)
    }

    @Test
    fun diffUsesLastEligibleOrdinalEvenWithOnlyNestedChanges() = runTest {
        val projection = Json.parseToJsonElement(
            """{
              "runs":[{"id":"done","status":"completed"},{"id":"active","status":"running"}],
              "checkpoints":[
                {"status":"missing","runId":"done","appRunOrdinal":3},
                {"status":"ready","runId":"active","appRunOrdinal":4},
                {"status":"stale","runId":"done","appRunOrdinal":5},
                {"status":"ready","runId":null,"appRunOrdinal":6},
                {"status":"ready","runId":"done","appRunOrdinal":1}
              ]
            }""",
        )
        for (root in listOf("", "+root")) {
            val queries = WorkspaceQueries { method, payload ->
                assertEquals(JsonPrimitive("thread"), payload["threadId"])
                when (method) {
                    "orchestration.getThreadProjection" -> projection
                    "orchestration.getFullThreadDiff" -> {
                        assertEquals(JsonPrimitive(3), payload["toTurnCount"])
                        Json.parseToJsonElement(
                            """{"diff":"$root","repositories":[{"name":"api","relativePath":"apps/api","repositoryPath":"api","diff":"+nested"}]}""",
                        )
                    }
                    else -> error(method)
                }
            }
            val diff = requireNotNull(queries.fullThreadDiff("thread"))
            assertTrue(diff.contains(root) && diff.contains("apps/api") && diff.contains("+nested"))
        }
    }

    @Test
    fun noCheckpointIsDifferentFromAnEmptyDiffOrAFailedRead() = runTest {
        val pending = WorkspaceQueries { method, _ ->
            assertEquals("orchestration.getThreadProjection", method)
            Json.parseToJsonElement("""{"runs":[],"checkpoints":[]}""")
        }
        assertNull(pending.fullThreadDiff("new"))
        val unchanged = WorkspaceQueries { method, _ ->
            when (method) {
                "orchestration.getThreadProjection" -> Json.parseToJsonElement(
                    """{"runs":[{"id":"done","status":"completed"}],"checkpoints":[{"runId":"done","appRunOrdinal":1,"status":"ready"}]}""",
                )
                "orchestration.getFullThreadDiff" -> Json.parseToJsonElement("""{"diff":""}""")
                else -> error(method)
            }
        }
        assertEquals("", unchanged.fullThreadDiff("unchanged"))
        val sleeping = WorkspaceQueries { _, _ ->
            Json.parseToJsonElement("""{"cached":true,"runs":[],"checkpoints":[]}""")
        }
        assertTrue(runCatching { sleeping.fullThreadDiff("new") }.isFailure)
        val offline = WorkspaceQueries { _, _ -> error("offline") }
        assertTrue(runCatching { offline.fullThreadDiff("thread") }.isFailure)
    }

    private val url = "https://forge.example/team/sub/repo/-/merge_requests/12"
    private val detail = """{"state":"merged","observedAt":8,"title":"Fix","headBranch":"fix","baseBranch":"stable","checks":[]}"""

    private fun pullRequest(checks: String?, detailResult: String = detail) = WorkspaceQueries { method, payload ->
        when (method) {
            "orchestration.getThreadProjection" -> Json.parseToJsonElement(
                """{"thread":{"projectId":"project","pullRequests":[
                    {"url":"another","host":"other","repository":"team/other","number":12},
                    {"url":"$url","host":"forge.example","repository":"team/sub/repo","number":12}
                ]}}""",
            )
            else -> {
                assertEquals(
                    Json.parseToJsonElement(
                        """{"projectId":"project","host":"forge.example","repository":"team/sub/repo","number":12,"allowStale":false}""",
                    ),
                    payload,
                )
                when (method) {
                    "pullRequests.detail" -> Json.parseToJsonElement(detailResult)
                    "pullRequests.checks" -> checks?.let(Json::parseToJsonElement) ?: error("offline")
                    else -> error(method)
                }
            }
        }
    }

    @Test
    fun checksUseTheMatchingLinkedRepositoryAndCannotReopenAMergedPr() = runTest {
        val checks = """{"observedAt":9,"state":"open","checks":[{"name":"lint","status":"failure"}]}"""
        val info = pullRequest(checks).pullRequestInfo("thread", url)
        assertEquals("merged", info.state)
        assertEquals("failure", info.checks.single().status)
        assertNull(info.checksWarning)
        val empty = pullRequest("""{"state":"merged","checks":[]}""").pullRequestInfo("thread", url)
        assertTrue(empty.checks.isEmpty())
        assertNull(empty.checksWarning)
    }

    @Test
    fun staleOrUnavailableChecksDoNotReplaceDetailOrLookEmptyAndOfflineDoesNotInventAState() = runTest {
        val withFailure = detail.replace("[]", """[{"name":"lint","status":"failure"}]""")
        for (checks in listOf(null, "null", """{"state":"open","observedAt":7,"checks":[]}""")) {
            val info = pullRequest(checks, withFailure).pullRequestInfo("thread", url)
            assertEquals("failure", info.checks.single().status)
            assertTrue(!info.checksWarning.isNullOrBlank())
        }
        val offline = WorkspaceQueries { _, _ -> error("offline") }
        assertTrue(runCatching { offline.pullRequestInfo("thread", url) }.isFailure)
        assertTrue(runCatching { pullRequest(null).pullRequestInfo("thread", "unlinked") }.isFailure)
    }

    @Test
    fun branchLinkUsesItsOwnProjectAndAFailedDetailReadStaysUnavailable() = runTest {
        val queries = WorkspaceQueries { method, payload ->
            if (method == "orchestration.getThreadProjection") {
                Json.parseToJsonElement(
                    """{"thread":{"projectId":"outer","branchPullRequest":{"projectId":"inner","repository":"org/repo","number":12,"url":"$url"}}}""",
                )
            } else {
                assertEquals("pullRequests.detail", method)
                assertEquals(JsonPrimitive("inner"), payload["projectId"])
                error("Could not read details")
            }
        }
        assertEquals("Could not read details", runCatching { queries.pullRequestInfo("thread", url) }.exceptionOrNull()?.message)
    }

    @Test
    fun listingAndPreviewKeepTheirOwnTruncationFlagsAndRejectMissingData() = runTest {
        val files = WorkspaceQueries { method, payload ->
            when (method) {
                "projects.listEntries" -> Json.parseToJsonElement(
                    """{"entries":[{"kind":"file","path":"src/text"}],"truncated":true}""",
                )
                "projects.readFile" -> when (payload["relativePath"]) {
                    JsonPrimitive("src/text") -> Json.parseToJsonElement("""{"contents":"a","truncated":false}""")
                    JsonPrimitive("large") -> Json.parseToJsonElement("""{"contents":"prefix","truncated":true}""")
                    else -> JsonNull
                }
                else -> error(method)
            }
        }
        val list = files.listProjectFiles("/project")
        assertTrue(list.truncated)
        assertEquals(ProjectFilePreview("a", false), files.readProjectFile("/project", list.entries.single().path))
        assertEquals(ProjectFilePreview("prefix", true), files.readProjectFile("/project", "large"))
        assertTrue(runCatching { files.readProjectFile("/project", "bad") }.isFailure)
    }
}
