package codes.t3.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import codes.t3.android.protocol.ProviderOption
import codes.t3.android.protocol.ProviderSkillOption
import codes.t3.android.protocol.ProviderSlashCommandOption
import codes.t3.android.protocol.WorkspaceCatalog
import codes.t3.android.ui.theme.T3Colors

enum class ComposerTriggerKind {
    SKILL,
    SLASH_COMMAND,
}

data class ComposerTrigger(
    val kind: ComposerTriggerKind,
    val query: String,
    val rangeStart: Int,
    val rangeEnd: Int,
)

enum class CompletionItemKind {
    SKILL,
    SLASH_COMMAND,
}

data class ComposerCompletionItem(
    val id: String,
    val kind: CompletionItemKind,
    val insertText: String,
    val title: String,
    val displayName: String? = null,
    val subtitle: String? = null,
    val badge: String? = null,
)

object ComposerCompletionLogic {
    private val CURRENCY_AMOUNT_REGEX =
        Regex("""^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$""")
    private val WORD_BOUNDARY_SEPARATORS = setOf('-', '_', ':', '/', '.', ' ')

    fun detectTrigger(text: String, cursorInput: Int): ComposerTrigger? {
        if (text.isEmpty()) return null
        val cursor = cursorInput.coerceIn(0, text.length)
        var tokenIdx = cursor - 1
        while (tokenIdx >= 0 && !text[tokenIdx].isWhitespace()) {
            tokenIdx -= 1
        }
        val tokenStart = tokenIdx + 1
        if (tokenStart >= cursor) return null

        val token = text.substring(tokenStart, cursor)
        if (token.startsWith("/")) {
            if (isPathWord(text, tokenStart, cursor)) return null
            return ComposerTrigger(
                kind = ComposerTriggerKind.SLASH_COMMAND,
                query = token.substring(1),
                rangeStart = tokenStart,
                rangeEnd = cursor,
            )
        }

        val firstChar = token[0]
        if (Character.getType(firstChar).toByte() == Character.CURRENCY_SYMBOL) {
            val query = token.substring(1)
            if (query.isNotEmpty() && CURRENCY_AMOUNT_REGEX.matches(query)) return null
            return ComposerTrigger(
                kind = ComposerTriggerKind.SKILL,
                query = query,
                rangeStart = tokenStart,
                rangeEnd = cursor,
            )
        }

        return null
    }

    private fun isPathWord(text: String, wordStart: Int, cursor: Int): Boolean {
        var wordEnd = cursor
        while (wordEnd < text.length && !text[wordEnd].isWhitespace()) {
            wordEnd += 1
        }
        for (i in (wordStart + 1) until wordEnd) {
            val ch = text[i]
            if (ch == '/' || ch == '\\') return true
        }
        return false
    }

    fun resolveProvider(
        providers: List<ProviderOption>,
        instanceId: String?,
        model: String? = null,
    ): ProviderOption? {
        if (providers.isEmpty()) return null
        if (!instanceId.isNullOrBlank()) {
            providers.firstOrNull { it.instanceId == instanceId }?.let { return it }
            providers.firstOrNull { it.driver == instanceId }?.let { return it }
        }
        if (!model.isNullOrBlank()) {
            providers.firstOrNull { p -> p.models.any { it.slug == model } }?.let { return it }
        }
        return providers.firstOrNull { it.state == "ready" } ?: providers.firstOrNull()
    }

    fun mergeCatalogs(
        provider: ProviderOption?,
        workspace: WorkspaceCatalog?,
    ): WorkspaceCatalog {
        val mergedSkills = LinkedHashMap<String, ProviderSkillOption>()
        for (skill in provider?.skills.orEmpty()) {
            mergedSkills[skill.name.lowercase()] = skill
        }
        for (skill in workspace?.skills.orEmpty()) {
            mergedSkills[skill.name.lowercase()] = skill
        }

        val mergedCommands = LinkedHashMap<String, ProviderSlashCommandOption>()
        for (cmd in provider?.slashCommands.orEmpty()) {
            mergedCommands[cmd.name.lowercase()] = cmd
        }
        for (cmd in workspace?.slashCommands.orEmpty()) {
            mergedCommands[cmd.name.lowercase()] = cmd
        }

        return WorkspaceCatalog(
            skills = mergedSkills.values.toList(),
            slashCommands = mergedCommands.values.toList(),
            slashCommandsPending = workspace?.slashCommandsPending == true,
        )
    }

    fun buildItems(
        trigger: ComposerTrigger,
        skills: List<ProviderSkillOption>,
        slashCommands: List<ProviderSlashCommandOption>,
        limit: Int = 24,
    ): List<ComposerCompletionItem> {
        val normalizedQuery = trigger.query.trim().lowercase()
        val eligibleSkills = LinkedHashMap<String, ProviderSkillOption>()
        for (skill in skills) {
            if (!skill.enabled || !skill.userInvocable) continue
            val key = skill.name.lowercase()
            if (key.isNotEmpty() && !eligibleSkills.containsKey(key)) {
                eligibleSkills[key] = skill
            }
        }

        data class RankedItem(
            val item: ComposerCompletionItem,
            val score: Int,
            val kindPriority: Int,
            val sortKey: String,
        )

        val ranked = mutableListOf<RankedItem>()

        when (trigger.kind) {
            ComposerTriggerKind.SKILL -> {
                for (skill in eligibleSkills.values) {
                    val subtitle = skill.shortDescription ?: skill.description
                    val score = scoreMatch(
                        query = normalizedQuery,
                        name = skill.name,
                        displayName = skill.displayName,
                        description = subtitle,
                    ) ?: continue
                    ranked += RankedItem(
                        item = ComposerCompletionItem(
                            id = "skill:${skill.name}",
                            kind = CompletionItemKind.SKILL,
                            insertText = "$${skill.name}",
                            title = "$${skill.name}",
                            displayName = skill.displayName?.takeIf { !it.equals(skill.name, ignoreCase = true) },
                            subtitle = subtitle,
                            badge = skill.scope,
                        ),
                        score = score,
                        kindPriority = 0,
                        sortKey = skill.name.lowercase(),
                    )
                }
            }
            ComposerTriggerKind.SLASH_COMMAND -> {
                val seenCommandNames = HashSet<String>()
                for (cmd in slashCommands) {
                    val key = cmd.name.lowercase()
                    if (key.isEmpty() || !seenCommandNames.add(key)) continue
                    val subtitle = cmd.description ?: cmd.inputHint
                    val score = scoreMatch(
                        query = normalizedQuery,
                        name = cmd.name,
                        displayName = null,
                        description = subtitle,
                    ) ?: continue
                    ranked += RankedItem(
                        item = ComposerCompletionItem(
                            id = "cmd:${cmd.name}",
                            kind = CompletionItemKind.SLASH_COMMAND,
                            insertText = "/${cmd.name}",
                            title = "/${cmd.name}",
                            subtitle = subtitle,
                            badge = "cmd",
                        ),
                        score = score,
                        kindPriority = 0,
                        sortKey = key,
                    )
                }
                for (skill in eligibleSkills.values) {
                    val key = skill.name.lowercase()
                    if (key in seenCommandNames) continue
                    val subtitle = skill.shortDescription ?: skill.description
                    val score = scoreMatch(
                        query = normalizedQuery,
                        name = skill.name,
                        displayName = skill.displayName,
                        description = subtitle,
                    ) ?: continue
                    ranked += RankedItem(
                        item = ComposerCompletionItem(
                            id = "skill:${skill.name}",
                            kind = CompletionItemKind.SKILL,
                            insertText = "$${skill.name}",
                            title = "$${skill.name}",
                            displayName = skill.displayName?.takeIf { !it.equals(skill.name, ignoreCase = true) },
                            subtitle = subtitle,
                            badge = skill.scope ?: "skill",
                        ),
                        score = score,
                        kindPriority = 1,
                        sortKey = key,
                    )
                }
            }
        }

        return ranked
            .sortedWith(compareBy<RankedItem>({ it.score }, { it.kindPriority }, { it.sortKey }))
            .take(limit)
            .map { it.item }
    }

    private fun scoreMatch(
        query: String,
        name: String,
        displayName: String?,
        description: String?,
    ): Int? {
        if (query.isEmpty()) return 0
        val lowerName = name.lowercase()
        val lowerDisplay = displayName?.lowercase()
        val lowerDesc = description?.lowercase()
        return when {
            lowerName == query -> 0
            lowerName.startsWith(query) -> 1
            matchesBoundary(lowerName, query) -> 2
            lowerDisplay != null && lowerDisplay.startsWith(query) -> 3
            lowerName.contains(query) -> 4
            lowerDisplay != null && lowerDisplay.contains(query) -> 5
            lowerDesc != null && lowerDesc.contains(query) -> 6
            else -> null
        }
    }

    private fun matchesBoundary(text: String, query: String): Boolean {
        var idx = text.indexOf(query)
        while (idx > 0) {
            if (text[idx - 1] in WORD_BOUNDARY_SEPARATORS) return true
            idx = text.indexOf(query, idx + 1)
        }
        return false
    }

    fun applyReplacement(
        text: String,
        rangeStart: Int,
        rangeEnd: Int,
        insertText: String,
    ): Pair<String, Int> {
        val safeStart = rangeStart.coerceIn(0, text.length)
        val safeEnd = rangeEnd.coerceIn(safeStart, text.length)
        val hasTrailingSpace = safeEnd < text.length && text[safeEnd] == ' '
        val effectiveEnd = if (hasTrailingSpace) safeEnd + 1 else safeEnd
        val replacement = "$insertText "
        val nextText = text.substring(0, safeStart) + replacement + text.substring(effectiveEnd)
        return nextText to (safeStart + replacement.length)
    }

    fun applyCompletion(
        value: TextFieldValue,
        trigger: ComposerTrigger,
        item: ComposerCompletionItem,
    ): TextFieldValue {
        val (nextText, nextCursor) = applyReplacement(
            text = value.text,
            rangeStart = trigger.rangeStart,
            rangeEnd = trigger.rangeEnd,
            insertText = item.insertText,
        )
        return TextFieldValue(
            text = nextText,
            selection = TextRange(nextCursor),
        )
    }
}

@Composable
fun ComposerCompletionPanel(
    trigger: ComposerTrigger?,
    skills: List<ProviderSkillOption>,
    slashCommands: List<ProviderSlashCommandOption>,
    isLoading: Boolean,
    onSelect: (ComposerCompletionItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (trigger == null) return

    val items = remember(trigger, skills, slashCommands) {
        ComposerCompletionLogic.buildItems(trigger, skills, slashCommands)
    }

    val headerTitle = when (trigger.kind) {
        ComposerTriggerKind.SKILL -> "Skills"
        ComposerTriggerKind.SLASH_COMMAND -> "Commands & Skills"
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(T3Colors.SurfaceElevated)
            .border(1.dp, T3Colors.Border, RoundedCornerShape(12.dp)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = headerTitle,
                style = MaterialTheme.typography.labelSmall,
                color = T3Colors.Muted,
                fontWeight = FontWeight.SemiBold,
            )
            if (items.isNotEmpty()) {
                Text(
                    text = "${items.size}",
                    style = MaterialTheme.typography.labelSmall,
                    color = T3Colors.Subtle,
                )
            }
            Spacer(Modifier.weight(1f))
            if (isLoading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.5.dp,
                    color = T3Colors.Accent,
                )
            }
        }
        HorizontalDivider(color = T3Colors.Border)

        if (items.isEmpty()) {
            Text(
                text = if (isLoading) {
                    "Loading skills…"
                } else if (trigger.kind == ComposerTriggerKind.SKILL) {
                    "No matching skills"
                } else {
                    "No matching commands or skills"
                },
                style = MaterialTheme.typography.bodySmall,
                color = T3Colors.Subtle,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            )
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 200.dp),
            ) {
                items(items, key = { it.id }) { item ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onSelect(item) }
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = item.title,
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.Medium,
                                ),
                                color = if (item.kind == CompletionItemKind.SKILL) T3Colors.Accent else T3Colors.Info,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!item.displayName.isNullOrBlank()) {
                                Text(
                                    text = item.displayName,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = T3Colors.Foreground,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                            }
                            Spacer(Modifier.weight(1f))
                            if (!item.badge.isNullOrBlank()) {
                                Text(
                                    text = item.badge,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = T3Colors.Subtle,
                                    maxLines = 1,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(T3Colors.Surface)
                                        .padding(horizontal = 6.dp, vertical = 2.dp),
                                )
                            }
                        }
                        if (!item.subtitle.isNullOrBlank()) {
                            Text(
                                text = item.subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = T3Colors.Muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    HorizontalDivider(color = T3Colors.Border.copy(alpha = 0.5f))
                }
            }
        }
    }
}
