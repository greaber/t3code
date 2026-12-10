package codes.t3.android.ui

import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderSkillOption
import codes.t3.android.protocol.ProviderSlashCommandOption
import codes.t3.android.protocol.T3AuthClient
import codes.t3.android.protocol.T3Commands
import codes.t3.android.protocol.T3ProtocolParser
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.ui.components.CompletionItemKind
import codes.t3.android.ui.components.ComposerCompletionLogic
import codes.t3.android.ui.components.ComposerTriggerKind
import codes.t3.android.ui.newthread.AddProjectPathHelper
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerCompletionAndProjectTests {
    private val json = T3AuthClient.DefaultJson

    @Test
    fun detectTrigger_handlesSkillsSlashCommandsMoneyAndPaths() {
        val bareSkill = ComposerCompletionLogic.detectTrigger("$", 1)
        assertNotNull(bareSkill)
        assertEquals(ComposerTriggerKind.SKILL, bareSkill!!.kind)
        assertEquals("", bareSkill.query)
        assertEquals(0, bareSkill.rangeStart)
        assertEquals(1, bareSkill.rangeEnd)

        val midSkill = ComposerCompletionLogic.detectTrigger("please run \$test-t3 on this", 19)
        assertNotNull(midSkill)
        assertEquals(ComposerTriggerKind.SKILL, midSkill!!.kind)
        assertEquals("test-t3", midSkill.query)
        assertEquals(11, midSkill.rangeStart)
        assertEquals(19, midSkill.rangeEnd)

        // Money amounts should not trigger skill completion.
        assertNull(ComposerCompletionLogic.detectTrigger("costs \$5", 8))
        assertNull(ComposerCompletionLogic.detectTrigger("budget \$10k.", 12))
        assertNull(ComposerCompletionLogic.detectTrigger("price €9.99", 11))

        val slash = ComposerCompletionLogic.detectTrigger("/comp", 5)
        assertNotNull(slash)
        assertEquals(ComposerTriggerKind.SLASH_COMMAND, slash!!.kind)
        assertEquals("comp", slash.query)

        // Filesystem paths with a second slash are not slash commands.
        assertNull(ComposerCompletionLogic.detectTrigger("/d/repos/simpcat", 16))
        assertNull(ComposerCompletionLogic.detectTrigger("/d/repos/simpcat", 2))
    }

    @Test
    fun buildItems_filtersRanksAndDedupesSkillsAndCommands() {
        val skills = listOf(
            ProviderSkillOption(name = "new-project", description = "Bootstrap a new repo", scope = "user"),
            ProviderSkillOption(name = "test-t3-app", description = "Test the web app", scope = "repo"),
            ProviderSkillOption(name = "test-t3-mobile", description = "Test mobile", scope = "repo"),
            ProviderSkillOption(name = "hidden-skill", enabled = true, userInvocable = false),
            ProviderSkillOption(name = "disabled-skill", enabled = false, userInvocable = true),
            ProviderSkillOption(name = "compact", description = "Duplicate of slash command"),
        )
        val commands = listOf(
            ProviderSlashCommandOption(name = "compact", description = "Compact conversation"),
            ProviderSlashCommandOption(name = "plan", description = "Switch to plan mode"),
        )

        val skillTrigger = ComposerCompletionLogic.detectTrigger("\$test", 5)!!
        val skillItems = ComposerCompletionLogic.buildItems(skillTrigger, skills, commands)
        assertEquals(listOf("\$test-t3-app", "\$test-t3-mobile"), skillItems.map { it.title })
        assertTrue(skillItems.all { it.kind == CompletionItemKind.SKILL })

        val allSkillsTrigger = ComposerCompletionLogic.detectTrigger("$", 1)!!
        val allSkills = ComposerCompletionLogic.buildItems(allSkillsTrigger, skills, commands)
        assertTrue(allSkills.none { it.title.contains("hidden-skill") || it.title.contains("disabled-skill") })

        val slashTrigger = ComposerCompletionLogic.detectTrigger("/", 1)!!
        val slashItems = ComposerCompletionLogic.buildItems(slashTrigger, skills, commands)
        // Slash command "compact" deduplicates against skill "compact"
        assertEquals(1, slashItems.count { it.title.endsWith("compact") })
        assertEquals("/compact", slashItems.first { it.title.endsWith("compact") }.title)
        assertTrue(slashItems.any { it.title == "\$new-project" })
    }

    @Test
    fun applyReplacement_insertsTokenAndAvoidsDoubleSpace() {
        val (text1, cursor1) = ComposerCompletionLogic.applyReplacement("run \$new", 4, 8, "\$new-project")
        assertEquals("run \$new-project ", text1)
        assertEquals(17, cursor1)

        val (text2, cursor2) = ComposerCompletionLogic.applyReplacement("run \$new now", 4, 8, "\$new-project")
        assertEquals("run \$new-project now", text2)
        assertEquals(17, cursor2)
    }

    @Test
    fun protocolParser_parsesSkillsCommandsWorkspaceSnapshotsAndBrowse() {
        val configObj = json.parseToJsonElement(
            """
            {
              "providers": [
                {
                  "instanceId": "claudeAgent",
                  "driver": "claudeAgent",
                  "label": "Claude",
                  "status": "ready",
                  "models": [{ "slug": "claude-sonnet", "name": "Sonnet", "isDefault": true }],
                  "skills": [
                    { "name": "new-project", "description": "Create repo", "path": "/home/grant/skills/new-project/SKILL.md", "scope": "user", "enabled": true }
                  ],
                  "slashCommands": [
                    { "name": "compact", "description": "Compact context" }
                  ]
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val providers = T3ProtocolParser.parseProvidersFromConfig(configObj)
        assertEquals(1, providers.size)
        assertEquals(1, providers[0].skills.size)
        assertEquals("new-project", providers[0].skills[0].name)
        assertEquals(1, providers[0].slashCommands.size)
        assertEquals("compact", providers[0].slashCommands[0].name)

        val refreshObj = json.parseToJsonElement(
            """
            {
              "providers": [
                {
                  "instanceId": "claudeAgent",
                  "skills": [
                    { "name": "new-project", "description": "Create repo", "path": "/home/grant/skills/new-project/SKILL.md", "scope": "user", "enabled": true }
                  ],
                  "slashCommands": [
                    { "name": "compact", "description": "Compact context" }
                  ],
                  "workspaceSnapshots": [
                    {
                      "cwd": "/d/repos/t3code",
                      "checkedAt": "2026-12-10T22:00:00Z",
                      "skills": [
                        { "name": "test-t3-app", "description": "Test web app", "path": "/d/repos/t3code/.agents/skills/test-t3-app/SKILL.md", "scope": "repo", "enabled": true }
                      ],
                      "slashCommands": [
                        { "name": "review", "description": "Review PR" }
                      ]
                    }
                  ]
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val catalog = T3ProtocolParser.parseWorkspaceCatalogFromRefresh(refreshObj, "claudeAgent", "/d/repos/t3code")
        assertEquals(listOf("new-project", "test-t3-app"), catalog.skills.map { it.name })
        assertEquals(listOf("compact", "review"), catalog.slashCommands.map { it.name })

        val merged = ComposerCompletionLogic.mergeCatalogs(
            ProviderOption(
                instanceId = "claudeAgent",
                driver = "claudeAgent",
                label = "Claude",
                state = "ready",
                skills = providers[0].skills,
                slashCommands = providers[0].slashCommands,
            ),
            WorkspaceCatalog(skills = catalog.skills, slashCommands = catalog.slashCommands),
        )
        assertEquals(2, merged.skills.size)
        assertEquals(2, merged.slashCommands.size)

        val browseObj = json.parseToJsonElement(
            """
            {
              "parentPath": "/d/repos",
              "entries": [
                { "name": "simpcat", "fullPath": "/d/repos/simpcat" },
                { "name": "t3code", "fullPath": "/d/repos/t3code" }
              ]
            }
            """.trimIndent(),
        ).jsonObject
        val browse = T3ProtocolParser.parseFilesystemBrowseResult(browseObj)
        assertEquals("/d/repos", browse.parentPath)
        assertEquals(listOf("simpcat", "t3code"), browse.entries.map { it.name })
        assertEquals("/d/repos/simpcat", browse.entries[0].fullPath)
    }

    @Test
    fun createProjectCommand_andPathHelpers_workCleanly() {
        val cmd = T3Commands.createProject(
            projectId = "project:123",
            title = "simpcat",
            workspaceRoot = "/d/repos/simpcat",
        )
        assertEquals("project.create", cmd["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals("project:123", cmd["projectId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("simpcat", cmd["title"]?.jsonPrimitive?.contentOrNull)
        assertEquals("/d/repos/simpcat", cmd["workspaceRoot"]?.jsonPrimitive?.contentOrNull)
        assertNull(cmd["createWorkspaceRootIfMissing"]?.jsonPrimitive?.booleanOrNull)

        assertEquals(
            "/d/repos/",
            AddProjectPathHelper.inferInitialBrowsePath(
                listOf("/d/repos/t3code", "/d/repos/syq", "/home/grant/.t3/projects/palisade"),
            ),
        )
        assertEquals("~/", AddProjectPathHelper.inferInitialBrowsePath(emptyList()))
        assertEquals("/d/", AddProjectPathHelper.parentDirectoryOf("/d/repos/"))
        assertEquals("/", AddProjectPathHelper.parentDirectoryOf("/d"))
        assertNull(AddProjectPathHelper.parentDirectoryOf("/"))
        assertEquals("simpcat", AddProjectPathHelper.folderBasename("/d/repos/simpcat/"))
        assertEquals(
            "/home/grant/work/foo",
            AddProjectPathHelper.resolveSubmitPath("~/work/foo/", "/home/grant/work", "/home/grant"),
        )
    }

    @Test
    fun launchThread_defaultsToFullAccess_andApprovalRequestJoinsTurnItemPrompt() {
        val launchCmd = T3Commands.launchThread(
            projectId = "project:1",
            title = "Test",
            instanceId = "antigravity",
            model = "gemini-4-neon",
        )
        assertEquals("full-access", launchCmd["runtimeMode"]?.jsonPrimitive?.contentOrNull)

        val projectionObj = json.parseToJsonElement(
            """
            {
              "thread": { "id": "thread:1", "title": "Approve edit" },
              "runs": [{ "id": "run:1", "status": "waiting" }],
              "visibleTurnItems": [
                {
                  "item": {
                    "id": "item:1",
                    "type": "approval_request",
                    "requestId": "req:42",
                    "requestKind": "file-change",
                    "prompt": "Edit /d/repos/t3code-android/AGENTS.md",
                    "reason": "Outside current workspace",
                    "ordinal": 0,
                    "createdAt": "2026-12-10T22:55:00Z",
                    "updatedAt": "2026-12-10T22:55:00Z"
                  }
                }
              ],
              "runtimeRequests": [
                {
                  "id": "req:42",
                  "kind": "file-change",
                  "status": "pending",
                  "createdAt": "2026-12-10T22:55:00Z"
                }
              ]
            }
            """.trimIndent(),
        ).jsonObject

        val parsed = T3ProtocolParser.parseThreadProjection(projectionObj, 12L)!!
        assertEquals(1, parsed.requests.size)
        val req = parsed.requests.first()
        assertEquals("Approve file change", req.title)
        assertEquals("Edit /d/repos/t3code-android/AGENTS.md", req.prompt)
        assertEquals("Outside current workspace", req.reason)
    }
}
