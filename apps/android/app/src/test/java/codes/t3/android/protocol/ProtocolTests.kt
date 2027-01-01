package codes.t3.android.protocol

import codes.t3.android.data.ThreadEntity
import codes.t3.android.sync.toEntity
import codes.t3.android.sync.withBadge

import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTests {
    private val json: Json = T3AuthClient.DefaultJson

    @Test
    fun undoRestoresTheInboxAnchorAndOrderWhileMoveToInboxUsesTheCurrentTime() {
        val undo = T3Commands.undoSettleThread("thread", 1000)
        assertEquals("thread.unsettle", undo.getValue("type").jsonPrimitive.content)
        assertEquals("1970-01-01T00:00:01Z", undo.getValue("restoreUnsettledAt").jsonPrimitive.content)
        assertEquals(JsonNull, T3Commands.undoSettleThread("thread", null).getValue("restoreUnsettledAt"))
        assertTrue("restoreUnsettledAt" !in T3Commands.settleThread("thread", false))
        assertEquals("a", T3Commands.pinThread("thread", true, "a").getValue("orderKey").jsonPrimitive.content)
        val shell = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"thread","activeOrderKey":"k1"}""").jsonObject,
        )!!
        val restore = T3Commands.reorderActiveThread(shell.threadId, requireNotNull(shell.sidebar.activeOrderKey))
        assertEquals("thread.active.reorder", restore.getValue("type").jsonPrimitive.content)
        assertEquals("k1", restore.getValue("orderKey").jsonPrimitive.content)
    }

    @Test
    fun threadListsKeepForksAndHideNestedAgentWork() {
        val cases = listOf(
            "{}" to false,
            """{"parentThreadId":"parent","relationshipToParent":"fork"}""" to false,
            """{"parentThreadId":"parent","relationshipToParent":"subagent"}""" to true,
            """{"sideChat":true}""" to true,
            """{"workflowStep":true}""" to true,
        )
        for ((lineage, hidden) in cases) {
            val shell = T3ProtocolParser.parseThreadShell(
                json.parseToJsonElement("""{"id":"thread","lineage":$lineage}""").jsonObject,
            )!!
            assertEquals(lineage, hidden, shell.isSubagent)
        }
    }

    @Test
    fun watcherDiscussionWaitsUntilTheThreadCanTakeMessages() {
        for (state in listOf("departing", "departed", "failed")) {
            val shell = json.parseToJsonElement("""{"id":"thread","handoff":{"state":"$state"}}""").jsonObject
            assertEquals(state, state == "failed", T3ProtocolParser.canDiscussSuggestion(shell, "thread"))
        }
    }

    @Test
    fun codexCatalogExposesEffortForAndroidLaunch() {
        val catalog = json.parseToJsonElement(
            """
            {
              "providers": [{
                "instanceId": "codex",
                "driver": "codex",
                "models": [{
                  "slug": "gpt-6.2-sol",
                  "capabilities": {
                    "optionDescriptors": [{
                      "id": "reasoningEffort",
                      "type": "select",
                      "currentValue": "medium",
                      "options": [
                        {"id": "medium", "label": "Medium", "isDefault": true},
                        {"id": "xhigh", "label": "Extra High"}
                      ]
                    }]
                  }
                }, {
                  "slug": "codex-limited",
                  "capabilities": {
                    "optionDescriptors": [{
                      "id": "reasoningEffort",
                      "type": "select",
                      "options": [
                        {"id": "medium", "label": "Medium", "isDefault": true},
                        {"id": "high", "label": "High"}
                      ]
                    }]
                  }
                }, {"slug": "no-effort"}]
              }]
            }
            """.trimIndent(),
        ).jsonObject
        val provider = T3ProtocolParser.parseProvidersFromConfig(catalog).single()
        val (model, limitedModel, modelWithoutEffort) = provider.models
        val effort = provider.reasoningEffortFor(model)!!
        assertEquals(listOf("Medium", "Extra High"), effort.choices.map { it.label })
        assertEquals("xhigh", effort.initialValue)
        assertEquals("medium", provider.reasoningEffortFor(limitedModel)?.initialValue)
        assertEquals(null, provider.reasoningEffortFor(modelWithoutEffort))

        for (value in listOf(effort.initialValue!!, "medium")) {
            val payload = T3Commands.launchThread(
                projectId = "project",
                title = "Start with chosen effort",
                instanceId = provider.instanceId,
                model = model.slug,
                effort = ProviderOptionSelection(effort.id, value),
                initialPrompt = "Hello agent",
            )
            val selection = payload.getValue("modelSelection").jsonObject
            assertEquals(
                json.parseToJsonElement("""[{"id":"reasoningEffort","value":"$value"}]""").jsonArray,
                selection.getValue("options"),
            )
        }
    }

    @Test
    fun parseServerInput_handlesPairingLinksAndBareHosts() {
        val fromQuery = T3AuthClient.parseServerInput("https://hetz.tail123.ts.net:3773/?token=t3p_abc")
        assertEquals("https://hetz.tail123.ts.net:3773", fromQuery.baseUrl)
        assertEquals("t3p_abc", fromQuery.credential)
        assertEquals("hetz", fromQuery.suggestedLabel)

        val fromFragment = T3AuthClient.parseServerInput("http://10.0.2.2:3773/#token=dev_123")
        assertEquals("http://10.0.2.2:3773", fromFragment.baseUrl)
        assertEquals("dev_123", fromFragment.credential)

        val fromDeepLink = T3AuthClient.parseServerInput(
            "t3code://pair?url=https%3A%2F%2Fmac.ts.net%3A3773&token=secret99",
        )
        assertEquals("https://mac.ts.net:3773", fromDeepLink.baseUrl)
        assertEquals("secret99", fromDeepLink.credential)

        val fromOfficialPairingUrl = T3AuthClient.parseServerInput(
            "t3code://pair?pairingUrl=https%3A%2F%2Fhetz.tail6d5af7.ts.net%3A8443%2Fpair%23token%3D7ZGSLT4HFEUX",
        )
        assertEquals("https://hetz.tail6d5af7.ts.net:8443", fromOfficialPairingUrl.baseUrl)
        assertEquals("7ZGSLT4HFEUX", fromOfficialPairingUrl.credential)
        assertEquals("hetz", fromOfficialPairingUrl.suggestedLabel)

        val hosted = "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token"
        val desktop = ParsedServerInput("https://desktop.tailnet.ts.net:44342", "pairing-token", "desktop")
        assertEquals(desktop, T3AuthClient.parseServerInput(hosted))
        assertEquals(desktop, T3AuthClient.parseServerInput(hosted, "separate-token"))
        assertEquals(desktop, T3AuthClient.parseServerInput(
            "t3code://pair?pairingUrl=" + java.net.URLEncoder.encode(hosted, "UTF-8"),
        ))
        assertEquals(desktop, T3AuthClient.parseServerInput(
            "https://app.t3.codes/pair?host=wss://desktop.tailnet.ts.net:44342/path&token=old#token=pairing-token",
        ))
        assertEquals(desktop, T3AuthClient.parseServerInput(
            "https://app.t3.codes/pair?host=//desktop.tailnet.ts.net:44342&token=pairing-token",
        ))
        assertTrue(runCatching {
            T3AuthClient.parseServerInput("https://app.t3.codes/pair?host=desktop", "separate-token")
        }.isFailure)
        for (host in listOf("", "ftp://desktop", "https://", "https://desk:99999")) {
            val failure = runCatching {
                T3AuthClient.parseServerInput("https://app.t3.codes/pair?host=$host#token=pairing-token")
            }.exceptionOrNull()
            assertTrue(failure is IllegalArgumentException && "pairing-token" !in failure.message.orEmpty())
        }

        val fromTailscaleIp = T3AuthClient.parseServerInput("100.64.0.5:3773", "tok_xyz")
        assertEquals("http://100.64.0.5:3773", fromTailscaleIp.baseUrl)
        assertEquals("tok_xyz", fromTailscaleIp.credential)
        assertEquals("100.64.0.5", fromTailscaleIp.suggestedLabel)
    }

    @Test
    fun buildWebSocketUrl_setsProtocolAndFrameParts() {
        val url = T3AuthClient.buildWebSocketUrl("https://hetz.ts.net:3773/", "abc+123")
        assertEquals(
            "wss://hetz.ts.net:3773/ws?orchestrationProtocol=2&frameParts=1&wsTicket=abc%2B123",
            url,
        )
    }

    @Test
    fun webSocketUpgradeTimeoutIsARetryableTransportError() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.NO_RESPONSE))
            val url = server.url("/ws").toString().replaceFirst("http://", "ws://")
            val client = OkHttpClient()
            try {
                val socket = EffectRpcSocket(client, url, this)
                val failure = runCatching { socket.connect(timeoutMs = 0) }.exceptionOrNull()
                assertTrue(failure is java.net.SocketTimeoutException)
            } finally {
                client.dispatcher.executorService.shutdown()
            }
        }
    }

    @Test
    fun missedReplyInterruptsOnlyThatRequestAndLeavesTheConnectionUsable() = runBlocking {
        MockWebServer().use { server ->
            val interrupted = kotlinx.coroutines.CompletableDeferred<String>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val obj = json.parseToJsonElement(text).jsonObject
                    when (obj["_tag"]?.jsonPrimitive?.contentOrNull) {
                        "Interrupt" -> interrupted.complete(obj.getValue("requestId").jsonPrimitive.content)
                        "Request" -> if (obj.getValue("tag").jsonPrimitive.content == "probe") {
                            val id = obj.getValue("id").jsonPrimitive.content
                            webSocket.send("""{"_tag":"Exit","requestId":"$id","exit":{"_tag":"Success","value":42}}""")
                            webSocket.close(1000, "done")
                        }
                    }
                }
            }))
            val client = OkHttpClient()
            val socket = EffectRpcSocket(client, server.url("/ws").toString().replaceFirst("http:", "ws:"), this)
            try {
                socket.connect()
                val error = runCatching { socket.call("blocked", timeoutMs = 0) }.exceptionOrNull()
                assertTrue(error is java.net.SocketTimeoutException)
                assertEquals("1", kotlinx.coroutines.withTimeout(5_000) { interrupted.await() })
                assertEquals("42", socket.call("probe", timeoutMs = 5_000).jsonPrimitive.content)
                org.junit.Assert.assertNull(kotlinx.coroutines.withTimeout(5_000) { socket.awaitClosed() })
            } finally {
                socket.close()
                client.dispatcher.executorService.shutdown()
            }
        }
    }

    @Test
    fun effectRpcSocket_handlesStreamsAcksAndSplitFrameParts() = runBlocking {
        val server = MockWebServer()
        val receivedAcks = mutableListOf<String>()

        server.enqueue(
            MockResponse().withWebSocketUpgrade(
                object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        val obj = json.parseToJsonElement(text).jsonObject
                        when (obj["_tag"]?.jsonPrimitive?.contentOrNull) {
                            "Request" -> {
                                val id = obj["id"]!!.jsonPrimitive.content
                                val fullChunk =
                                    """{"_tag":"Chunk","requestId":"$id","values":[{"kind":"thread.up-to-date","threadId":"t1","sequence":42}]}"""
                                // Split across two frameParts (\u001e prefix on part 1)
                                val splitAt = fullChunk.length / 2
                                webSocket.send("\u001e" + fullChunk.substring(0, splitAt))
                                webSocket.send(fullChunk.substring(splitAt))
                            }
                            "Ack" -> {
                                val reqId = obj["requestId"]!!.jsonPrimitive.content
                                receivedAcks.add(reqId)
                                webSocket.send(
                                    """{"_tag":"Exit","requestId":"$reqId","exit":{"_tag":"Success","value":null}}""",
                                )
                                webSocket.close(1000, "done")
                            }
                        }
                    }

                    override fun onOpen(webSocket: WebSocket, response: Response) = Unit
                },
            ),
        )
        server.start()

        try {
            val client = OkHttpClient()
            val wsUrl = server.url("/ws").toString().replaceFirst("http://", "ws://")
            val socket = EffectRpcSocket(
                httpClient = client,
                wsUrl = wsUrl,
                scope = this,
                pingIntervalMs = 60_000L,
            )
            socket.connect()

            val items = socket.subscribe(
                T3RpcMethods.SYNC_THREADS,
                buildJsonObject { put("acceptBoundedSnapshot", true) },
            ).toList()

            assertEquals(1, items.size)
            val first = items.first() as JsonObject
            assertEquals("thread.up-to-date", first["kind"]?.jsonPrimitive?.contentOrNull)
            assertEquals("t1", first["threadId"]?.jsonPrimitive?.contentOrNull)
            assertTrue("Expected stream Ack backpressure frame", receivedAcks.isNotEmpty())
            socket.close()
            client.dispatcher.executorService.shutdown()
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun anInterruptedThreadLaunchRetriesTheSameCommandOnlyForTheSameDraft() {
        val draft = ThreadLaunchDraft("one", "project", "replay", "test", null, "full-access", null, "Go")
        val attempt = ThreadLaunchAttempt()
        val sent = attempt.prepare(draft)
        val retry = attempt.prepare(draft.copy())
        assertEquals(sent, retry)
        val edited = attempt.prepare(draft.copy(prompt = "Go again"))
        assertTrue(sent["commandId"] != edited["commandId"])
        assertTrue(sent["initialMessage"]!!.jsonObject["messageId"] != edited["initialMessage"]!!.jsonObject["messageId"])
        val otherServer = attempt.prepare(draft.copy(prompt = "Go again", envId = "two"))
        assertTrue(edited["commandId"] != otherServer["commandId"])
        assertTrue(sent["commandId"] != ThreadLaunchAttempt().prepare(draft)["commandId"])
        assertEquals(json.parseToJsonElement("""{"type":"root"}"""), sent["workspaceStrategy"])
        val worktree = draft.copy(worktreeBase = WorktreeBase("origin/grant/main", startFromOrigin = true))
        val launched = attempt.prepare(worktree)
        assertEquals(
            json.parseToJsonElement("""{"type":"worktree","baseRef":"origin/grant/main","startFromOrigin":true}"""),
            launched["workspaceStrategy"],
        )
        assertEquals(launched, attempt.prepare(worktree.copy()))
        val local = attempt.prepare(worktree.copy(worktreeBase = WorktreeBase("release", startFromOrigin = false)))
        assertTrue(local["commandId"] != launched["commandId"])
        assertEquals(
            json.parseToJsonElement("""{"type":"worktree","baseRef":"release","startFromOrigin":false}"""),
            local["workspaceStrategy"],
        )
    }

    @Test
    fun liveMessageAndTurnItemUseOneRowButRepeatedTextHasDistinctIds() {
        val message = json.parseToJsonElement(
            """{"id":"msg:123","role":"user","text":"please continue"}""",
        ).jsonObject
        val turn = json.parseToJsonElement(
            """{"id":"turn-item:message:msg%3A123","type":"user_message","messageId":"msg:123","text":"please continue","ordinal":6}""",
        ).jsonObject
        val repeat = json.parseToJsonElement(
            """{"id":"msg:456","role":"user","text":"please continue"}""",
        ).jsonObject
        val fallback = T3ProtocolParser.parseMessageAsTurnItem(message, 1)!!
        val confirmed = T3ProtocolParser.parseTurnItem(turn, 2)!!
        val other = T3ProtocolParser.parseMessageAsTurnItem(repeat, 3)!!
        assertEquals(fallback.itemId, confirmed.itemId)
        assertTrue(other.itemId != confirmed.itemId)
        assertEquals(6, confirmed.ordinal)
    }

    @Test
    fun liveAssistantMessagesAndTheirTurnItemsShareAnIdAcrossPhases() {
        for (phase in listOf("commentary", "partial_answer", "final_answer")) {
            val message = json.parseToJsonElement(
                """{"id":"message:$phase","role":"assistant","text":"Hello"}""",
            ).jsonObject
            val turn = json.parseToJsonElement(
                """{"id":"turn:$phase","type":"assistant_message","messageId":"message:$phase",
                    "phase":"$phase","text":"Hello","ordinal":6}""",
            ).jsonObject
            val parsed = T3ProtocolParser.parseTurnItem(turn, 2)!!
            assertEquals(T3ProtocolParser.parseMessageAsTurnItem(message, 1)!!.itemId, parsed.itemId)
            assertEquals(6, parsed.ordinal)
            assertEquals(phase, parsed.title)
        }
    }

    @Test
    fun sentMessagesBecomeFullRepliesOnlyForConfirmedT3ToolResults() {
        val text = "界".repeat(4000)
        fun parse(tool: String, status: String = "completed", output: String = """{"sentMessage":"$text"}""") =
            T3ProtocolParser.parseTurnItem(json.parseToJsonElement(
                """{"type":"dynamic_tool","id":"sent","toolName":"$tool","status":"$status",
                    "input":{"message":"draft"},"output":$output,"outputOmitted":true}""",
            ).jsonObject, 5)!!

        for (tool in listOf("send_to_user", "mcp__t3-code__send_to_user", "t3_code_direct.send_to_user",
            "mcp_t3-code_send_to_user", "mcp__t3_code_direct__send_to_user completed",
            "T3 Code send_to_user", "t3-code-thread_1_send_to_user", "execute")) {
            val parsed = parse(tool)
            assertEquals(tool, "assistant_message", parsed.type)
            assertEquals("assistant", parsed.role)
            assertEquals("sent", parsed.itemId)
            assertEquals(text, parsed.text)
        }
        for (item in listOf(
            parse("other.send_to_user"), parse("mcp__other__send_to_user"), parse("read"),
            parse("send_to_user", "running"), parse("send_to_user", "failed"),
            parse("send_to_user", output = "null"),
            parse("send_to_user", output = """{"isError":true,"sentMessage":"no"}"""),
            parse("send_to_user", output = """{"sentMessage":" "}"""),
            parse("send_to_user", output = """{"sentMessage":"${text}!"}"""),
            parse("send_to_user", output = """{"sentMessage":42}"""),
        )) {
            assertEquals("dynamic_tool", item.type)
        }
    }

    @Test
    fun userRoleMessagesFromAnAgentAreAttributedOnBothStreams() {
        fun titles(metadata: String): List<String?> {
            val obj = json.parseToJsonElement(
                """{"id":"turn","messageId":"m","type":"user_message","role":"user","text":"Hello",$metadata}""",
            ).jsonObject
            return listOf(
                T3ProtocolParser.parseTurnItem(obj, 1)!!.title,
                T3ProtocolParser.parseMessageAsTurnItem(obj, 1)!!.title,
            )
        }
        assertEquals(listOf("Agent", "Agent"), titles(""""createdBy":"agent","senderThreadId":"another""""))
        assertEquals(listOf("Agent · Review", "Agent · Review"), titles(""""createdBy":"agent","linkedSender":{"title":"Review"}"""))
        assertEquals(listOf("T3 Code", "T3 Code"), titles(""""createdBy":"agent","creationSource":"server""""))
        assertEquals(listOf(null, null), titles(""""createdBy":"user""""))
    }

    @Test
    fun backgroundNotificationsKeepTheirDetailsWithoutEchoingTheAgentPromptAsMyMessage() {
        val message = json.parseToJsonElement(
            """{"id":"m","role":"user","text":"Internal wake","notification":{"summary":"Review finished"}}""",
        ).jsonObject
        assertEquals(null, T3ProtocolParser.parseMessageAsTurnItem(message, 1))
        val completion = json.parseToJsonElement(
            """{"id":"d","role":"user","text":"Internal wake","delegatedCompletion":{"parentRunId":"p","taskIds":["t"]}}""",
        ).jsonObject
        assertEquals(null, T3ProtocolParser.parseMessageAsTurnItem(completion, 1))
        assertEquals("Internal wake", T3ProtocolParser.parseMessageAsTurnItem(
            JsonObject(completion - "delegatedCompletion"), 1,
        )?.text)
        val notice = T3ProtocolParser.parseTurnItem(json.parseToJsonElement(
            """{"type":"notification","id":"n","summary":"Review finished","detail":"Two findings."}""",
        ).jsonObject, 1)!!
        assertEquals("Review finished", notice.title)
        assertEquals("Two findings.", notice.text)
    }

    @Test fun watcherSuggestionHistorySurvivesTimelineStorage() {
        val row = T3ProtocolParser.parseTurnItem(json.parseToJsonElement(
            """{"type":"system_notice","id":"n","message":"Suggestion","suggestionHistory":{"outcome":"message",
               "suggestion":{"id":"s","watcherThreadId":"overview","headline":"Pause?","reason":"Costs",
               "drafts":[{"label":"Stop","text":"Stop now"}],"order":1}}}""",
        ).jsonObject, 1)!!.toEntity("env", "t")
        val history = requireNotNull(SuggestionHistory.parse(row.detailJson))
        assertEquals("overview", history.suggestion.watcherThreadId)
        assertEquals("Stop now", history.suggestion.drafts.single().text)
        assertEquals("message", history.outcome)
    }

    @Test fun inboxStatusKeepsEachListAndAnUnreadableOneCountsAsNone() {
        fun parsed(status: String) = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"t","inboxStatus":$status}""").jsonObject,
        )!!.sidebar.inboxStatus
        assertEquals(
            InboxStatus(listOf("Which one?"), listOf(InboxStatus.Wait("a fix", 2_000)), listOf("clearer errors"), 1_000),
            parsed("""{"asks":["Which one?"],"waitingFor":[{"what":"a fix","until":"1970-01-01T00:00:02.000Z"}],
                "followUps":["clearer errors"],"askedAt":"1970-01-01T00:00:01.000Z"}"""),
        )
        assertEquals(InboxStatus(), parsed("""{"asks":[],"waitingFor":[],"followUps":[],"askedAt":null}"""))
        for (none in listOf("null", "{}", """"later shape"""", """{"asks":[],"waitingFor":{},"followUps":[]}""")) {
            assertEquals(none, null, parsed(none))
        }
        assertEquals(null, T3ProtocolParser.parseThreadShell(json.parseToJsonElement("""{"id":"t"}""").jsonObject)!!.sidebar.inboxStatus)
    }

    @Test fun questionLinesFollowTheirRequest() {
        fun asked(request: String) = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"t","pendingRuntimeRequest":$request}""").jsonObject,
        )!!
        val shell = asked("""{"id":"r","kind":"user_input","questions":["Which region?","Keep it?"]}""")
        assertEquals(listOf("Which region?", "Keep it?"), shell.sidebar.questions)
        assertEquals("an older server", null, asked("""{"id":"r","kind":"user_input"}""").sidebar.questions)
        assertEquals(null, asked("null").sidebar.questions)
        val row = ThreadEntity(
            "env", "t", "p", "Title", "waiting", null, null, "", "", null, "auto", "default", null, null, null,
            shell.hasPendingRequest, shell.pendingRequestKind, shell.pendingRequestId, false, null, null, null, null,
            null, null, null, updatedAt = 1, createdAt = 1, lastVisitedAt = null, sidebar = shell.sidebar,
        )
        assertEquals(row, row.withBadge("r", "user_input"))
        assertEquals("answered on this phone", null, row.withBadge(null, null).sidebar.questions)
        assertEquals("another request came first", null, row.withBadge("other", "user_input").sidebar.questions)
    }

    @Test fun heldWorkCountsOnlyWhatTheAgentWaitsFor() {
        fun held(tasks: String) = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"t","status":"completed","pendingBackgroundTasks":[$tasks]}""").jsonObject,
        )!!.sidebar.heldWork
        val watch = """{"taskId":"pull-request-watch:github.com/a/b#1","kind":"monitor","description":"Watching"}"""
        assertEquals(null, held("""{"taskId":"dev","kind":"command","description":"npm run dev"},$watch"""))
        assertEquals(
            HeldWork(agents = 2, pullRequests = 1, tasks = listOf("npm test", "")),
            held("""{"taskId":"a","kind":"subagent"},{"taskId":"b","kind":"subagent","awaited":true},
                ${watch.dropLast(1)},"awaited":true},{"taskId":"c","kind":"command","awaited":true,"description":" npm test "},
                {"taskId":"d","kind":"background_task"}"""),
        )
    }

    @Test fun lastOpenedNeedsAnOpenAndThenFollowsTheVisit() {
        fun opened(fields: String) = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"t","createdAt":"1970-01-01T00:00:05.000Z"$fields}""").jsonObject,
        )!!.sidebar.lastOpenedAt
        fun visited(second: Int) = ""","lastVisitedAt":"1970-01-01T00:00:0$second.000Z""""
        assertEquals("the server doesn't record visits", null, opened(""))
        assertEquals("never", 0L, opened(""","lastVisitedAt":null"""))
        assertEquals("only a read mark, which nobody made", 0L, opened(visited(6)))
        assertEquals(6_000L, opened("""${visited(4)},"opens":{"openedAt":6000,"score":1,"picks":[]}"""))
        assertEquals(8_000L, opened("""${visited(8)},"opens":{"openedAt":6000,"score":1,"picks":[]}"""))
        assertEquals(0L, opened("""${visited(8)},"opens":null"""))
    }

    @Test fun aLineIsDismissedAndBroughtBackByItsOwnText() {
        val line = InboxLine(InboxLine.Kind.FollowUp, "Tidy up")
        for ((dismissed, type) in listOf(true to "thread.inbox-line.dismiss", false to "thread.inbox-line.restore")) {
            val command = T3Commands.setLineDismissed("t", line, dismissed)
            assertEquals(type, command["type"]!!.jsonPrimitive.content)
            assertEquals("t", command["threadId"]!!.jsonPrimitive.content)
            assertEquals(json.parseToJsonElement("""{"kind":"follow-up","text":"Tidy up"}"""), command["line"])
        }
    }

    @Test fun aWaitingThreadKeepsWhenTheUsersLastMessageWasAnswered() {
        fun answered(fields: String) = T3ProtocolParser.parseThreadShell(
            json.parseToJsonElement("""{"id":"t","createdAt":"1970-01-01T00:00:05.000Z"$fields}""").jsonObject,
        )!!.sidebar.answeredAt
        assertEquals(6_000L, answered(""","latestUserAuthoredRunCompletedAt":"1970-01-01T00:00:06.000Z""""))
        assertEquals(null, answered(""","latestUserAuthoredRunCompletedAt":null"""))
        assertEquals(null, answered(""))
    }

    @Test
    fun historyPreservesOpaqueCursorsAndResolvesTheServerRoute() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(
                """{"items":[{"item":{"id":"older","ordinal":16,"type":"user_message","messageId":"m","text":"Earlier"}}],
                "hasMoreHistory":false,"nextCursor":null}""",
            ))
            val client = OkHttpClient()
            try {
                val auth = T3AuthClient({ _, tailnet ->
                    assertEquals("mesh", tailnet)
                    client
                })
                val page = auth.threadHistory(server.url("/base/").toString(), "test", "mesh", "thread/a", "a+/= &b")
                val request = server.takeRequest()
                assertEquals("/base/api/orchestration/threads/thread%2Fa/history", request.requestUrl!!.encodedPath)
                assertEquals("a+/= &b", request.requestUrl!!.queryParameter("cursor"))
                assertEquals("2", request.getHeader("x-t3-orchestration-protocol"))
                assertEquals("Bearer test", request.getHeader("Authorization"))
                val item = T3ProtocolParser.parseHistoryPage(page).single()
                assertEquals("msg:m", item.itemId)
                assertEquals(16, item.ordinal)
            } finally {
                client.dispatcher.executorService.shutdown()
            }
        }
    }

    @Test
    fun forkHistoryKeepsAncestorOrderEvenWhenLocalIdsAndOrdinalsRestart() {
        val rows = """[
            {"visibility":"inherited","sourceThreadId":"root","sourceItemId":"same",
             "item":{"id":"same","type":"user_message","ordinal":100,"messageId":"m","text":"First"}},
            {"visibility":"inherited","sourceThreadId":"parent","sourceItemId":"same",
             "item":{"id":"same","type":"user_message","ordinal":50,"messageId":"m","text":"Second"}},
            {"visibility":"local","sourceThreadId":"child","sourceItemId":"same",
             "item":{"id":"same","type":"user_message","ordinal":1,"messageId":"m","text":"Third"}}
        ]"""
        val page = T3ProtocolParser.parseHistoryPage(json.parseToJsonElement("""{"items":$rows}""").jsonObject)
        val snapshot = T3ProtocolParser.parseThreadProjection(
            json.parseToJsonElement("""{"thread":{"id":"child"},"visibleTurnItems":$rows}""").jsonObject, 1,
        )!!
        assertEquals(page, snapshot.items)
        assertEquals(3, page.map { it.itemId }.distinct().size)
        assertEquals(listOf("First", "Second", "Third"), page.sortedBy { it.ordinal }.map { it.text })
        assertEquals(1, page.last().ordinal)
    }

    @Test
    fun optionalQuestionsAndEmptyMultiSelectDoNotBlockRequiredAnswers() {
        val questions = T3ProtocolParser.parseQuestionsFromPayload(
            """{"questions":[
                {"id":"a","question":"Pick one","options":[{"label":"Yes"}]},
                {"id":"b","question":"Skip","required":false,"options":[{"label":"No"}]},
                {"id":"c","question":"Select any","multiSelect":true,"options":[{"label":"One"},{"label":"Two"}]}
            ]}""",
        )
        assertEquals(null, T3Commands.userInputAnswers(questions, emptyMap(), emptyMap()))
        val answers = T3Commands.userInputAnswers(questions, mapOf("a" to listOf("Yes")), emptyMap())!!
        assertEquals(json.parseToJsonElement("""{"a":"Yes","c":[]}"""), answers)
        val multiple = T3Commands.userInputAnswers(
            questions, mapOf("c" to listOf("One", "Two")), mapOf("a" to "Custom"),
        )!!
        val command = T3Commands.respondUserInput("thread", "request", multiple)
        assertEquals(json.parseToJsonElement("""{"a":"Custom","c":["One","Two"]}"""), command["answers"])
    }

    @Test
    fun liveQuestionUsesTheRuntimeRequestIdAndClosesWhenResolved() {
        val turn = json.parseToJsonElement(
            """{"id":"turn:question","type":"user_input_request","requestId":"req:abc","status":"waiting",
                "questions":[{"id":"q1","question":"Which benchmark?","options":[{"label":"Cold start"}]}]}""",
        ).jsonObject
        val opened = T3ProtocolParser.parseRuntimeRequest(turn)!!
        assertEquals("req:abc", opened.requestId)
        assertEquals("pending", opened.status)
        assertEquals("Cold start", T3ProtocolParser.parseQuestionsFromPayload(opened.payloadJson).single().options.single().label)
        val closed = T3ProtocolParser.parseRuntimeRequest(buildJsonObject {
            turn.forEach { (key, value) -> put(key, value) }
            put("status", "completed")
        })!!
        assertEquals("resolved", closed.status)
        val asyncRequest = json.parseToJsonElement(
            """{"id":"req:abc","kind":"user_input","status":"pending","responseCapability":{"type":"message"}}""",
        ).jsonObject
        val linked = T3ProtocolParser.parseRuntimeRequest(asyncRequest, turn)!!
        assertEquals(false, T3ProtocolParser.canDismissQuestion(opened.payloadJson))
        assertEquals(true, T3ProtocolParser.canDismissQuestion(linked.payloadJson))
        assertEquals(linked.payloadJson, T3ProtocolParser.questionPayload(turn, asyncRequest))
        assertEquals(linked.payloadJson, T3ProtocolParser.questionPayload(turn, json.parseToJsonElement(linked.payloadJson).jsonObject))
        assertEquals("turn:question", T3ProtocolParser.requestItemId(linked.payloadJson))
        val command = T3Commands.dismissUserInput("thread", linked.requestId)
        assertEquals("thread.user-input.dismiss", command["type"]?.jsonPrimitive?.content)
        assertEquals("req:abc", command["requestId"]?.jsonPrimitive?.content)
        assertEquals("thread", command["threadId"]?.jsonPrimitive?.content)
        val dismissed = T3ProtocolParser.parseTurnItem(buildJsonObject {
            turn.forEach { (key, value) -> put(key, value) }
            put("status", "cancelled")
        }, 1)!!
        assertEquals("Question closed", dismissed.title)
    }

    @Test
    fun blockingQuestionCanCloseOnlyWhenItsProviderAllowsIt() {
        val turn = json.parseToJsonElement(
            """{"id":"turn:question","type":"user_input_request","requestId":"req:abc","status":"waiting",
                "questions":[{"id":"q1","question":"Which benchmark?","options":[{"label":"Cold start"}]}]}""",
        ).jsonObject
        fun payload(capability: String) = T3ProtocolParser.parseRuntimeRequest(
            json.parseToJsonElement(
                """{"id":"req:abc","kind":"user_input","status":"pending","responseCapability":$capability}""",
            ).jsonObject, turn,
        )!!.payloadJson
        val live = payload("""{"type":"live","providerSessionId":"s"}""")
        val dismissible = payload("""{"type":"live","providerSessionId":"s","dismissible":true}""")
        val message = payload("""{"type":"message"}""")
        assertEquals(listOf(false, true, true), listOf(live, dismissible, message).map(T3ProtocolParser::canDismissQuestion))
        // Answers are sent differently, and only a blocking question holds up what the user types.
        assertEquals(listOf(false, false, true), listOf(live, dismissible, message).map(T3ProtocolParser::isMessageQuestion))
        assertEquals(listOf(false, true, false),
            listOf(live, dismissible, message).map(T3ProtocolParser::isDismissibleBlockingQuestion))
        // A question is parsed once from the server and again when it merges into the stored row.
        fun merge(latest: String, previous: String) = T3ProtocolParser.questionPayload(
            json.parseToJsonElement(latest).jsonObject, json.parseToJsonElement(previous).jsonObject,
        )
        val turnOnly = T3ProtocolParser.parseRuntimeRequest(turn)!!.payloadJson
        val lost = payload("""{"type":"not_resumable","reason":"gone"}""")
        assertEquals(true, T3ProtocolParser.canDismissQuestion(merge(turnOnly, dismissible)))
        assertEquals(true, T3ProtocolParser.canDismissQuestion(merge(dismissible, turnOnly)))
        assertEquals(false, T3ProtocolParser.canDismissQuestion(merge(lost, dismissible)))
    }

    @Test
    fun protocolParser_decodesProjectionAndUserQuestions() {
        val projectionJson = json.parseToJsonElement(
            """
            {
              "thread": { "id": "thread:1", "title": "Fix sync" },
              "runs": [{ "id": "run:1", "status": "running" }],
              "messages": [{ "id": "m1", "role": "user", "text": "Hello agent" }],
              "visibleTurnItems": [
                {
                  "item": {
                    "id": "item:1",
                    "type": "user_message",
                    "messageId": "m1",
                    "text": "",
                    "ordinal": 0,
                    "createdAt": "2026-12-03T10:00:00Z",
                    "updatedAt": "2026-12-03T10:00:00Z"
                  }
                },
                {
                  "item": {
                    "id": "item:2",
                    "type": "assistant_message",
                    "messageId": "m2",
                    "text": "On it!",
                    "streaming": true,
                    "ordinal": 1,
                    "createdAt": "2026-12-03T10:00:01Z",
                    "updatedAt": "2026-12-03T10:00:02Z"
                  }
                }
              ],
              "runtimeRequests": [
                {
                  "id": "req:1",
                  "kind": "user_input",
                  "status": "pending",
                  "createdAt": "2026-12-03T10:00:03Z",
                  "questions": [
                    {
                      "id": "q1",
                      "header": "Transport",
                      "question": "Use direct Tailscale?",
                      "options": [{ "label": "Yes", "description": "1-hop" }]
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val parsed = T3ProtocolParser.parseThreadProjection(projectionJson, 99L)!!
        assertEquals("thread:1", parsed.threadId)
        assertEquals("running", parsed.status)
        assertEquals("run:1", parsed.activeRunId)
        assertEquals(2, parsed.items.size)
        assertEquals("Hello agent", parsed.items[0].text)
        assertEquals("On it!", parsed.items[1].text)
        assertTrue(parsed.items[1].streaming)
        assertEquals(1, parsed.requests.size)

        val questions = T3ProtocolParser.parseQuestionsFromPayload(parsed.requests[0].payloadJson)
        assertEquals(1, questions.size)
        assertEquals("Use direct Tailscale?", questions[0].question)
        assertEquals("Yes", questions[0].options[0].label)
    }

    @Test
    fun t3LinkNative_resolvesVirtualUrlsAndParsesStatus() {
        assertEquals(
            "http://127.0.0.1:41235/nodes/j3",
            T3LinkNative.resolveBaseUrl("t3link://j3", "http://127.0.0.1:41235/"),
        )
        assertEquals(
            "http://127.0.0.1:41235",
            T3LinkNative.resolveBaseUrl("t3link://default", "http://127.0.0.1:41235"),
        )
        assertEquals(
            null,
            T3LinkNative.resolveBaseUrl("t3link://hetz", null),
        )
        assertEquals(
            "https://hetz.ts.net:8443",
            T3LinkNative.resolveBaseUrl("https://hetz.ts.net:8443", null),
        )

        val status = T3LinkNative.parseStatus(
            """{"node_id":"phone","connected":true,"transport":"quic","negotiated_kx":"pq-enforced(MLKEM1024|X25519MLKEM768)","rtt_ms":12,"known_nodes":4,"pending_outbox":1}""",
        )
        assertTrue(status.started)
        assertTrue(status.connected)
        assertEquals("phone", status.nodeId)
        assertEquals("quic", status.transport)
        assertEquals(12L, status.rttMs)
        assertEquals(4, status.knownNodes)
        assertEquals(1, status.pendingOutbox)

        assertTrue(T3LinkNative.isPairInviteUri("t3code://link-pair?hub=hz.fri.nz:443&pin=sha256:abc&code=0123456789abcdef"))
        assertTrue(T3LinkNative.isPairInviteUri("  T3LINK://PAIR?hub=hz.fri.nz:443&pin=sha256:abc&code=0123456789abcdef  "))
        assertEquals(false, T3LinkNative.isPairInviteUri("t3code://pair?pairingUrl=https://hetz.ts.net:8443"))
        assertEquals(false, T3LinkNative.isPairInviteUri("""{"node_id":"phone"}"""))
        assertEquals(false, T3LinkNative.isPairInviteUri(""))
    }
}
