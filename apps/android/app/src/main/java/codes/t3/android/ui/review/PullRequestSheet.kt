package codes.t3.android.ui.review

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.theme.T3Colors
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PullRequestSheet(
    envId: String,
    prUrl: String,
    prNumber: Int?,
    threadId: String,
    syncManager: T3SyncManager,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val result = reviewResult(envId, threadId, prUrl) {
        syncManager.workspace(envId).pullRequestInfo(threadId, prUrl)
    }
    val info = result?.getOrNull()

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = T3Colors.Surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = info?.title ?: (prNumber?.let { "Pull Request #$it" } ?: "Pull Request"),
                    style = MaterialTheme.typography.titleMedium,
                    color = T3Colors.Foreground,
                    modifier = Modifier.weight(1f),
                )
                info?.state?.let { st ->
                    val (bg, fg) = when (st.lowercase()) {
                        "merged" -> T3Colors.InfoSurface to T3Colors.Info
                        "open" -> T3Colors.AccentSurface to T3Colors.Accent
                        else -> T3Colors.DestructiveSurface to T3Colors.Destructive
                    }
                    Text(
                        text = st.uppercase(),
                        style = MaterialTheme.typography.labelSmall,
                        color = fg,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(bg)
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
            }

            if (result == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(color = T3Colors.Accent, modifier = Modifier.size(28.dp))
                }
            } else if (info == null) {
                Text(
                    text = "Pull request status unavailable. " + result.exceptionOrNull()?.message.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = T3Colors.Warning,
                )
            } else {
                Text(
                    text = "${info.headBranch} → ${info.baseBranch}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = T3Colors.Muted,
                )
                info.observedAt?.let { time ->
                    val date = remember(time) {
                        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT)
                            .withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(time))
                    }
                    Text("Status as of $date", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                }
                info.checksWarning?.let { message ->
                    Text(message, style = MaterialTheme.typography.bodySmall, color = T3Colors.Warning)
                }
                if (info.checks.isNotEmpty()) {
                    Text(
                        text = if (info.checksWarning == null) "CI Checks" else "Checks from pull request details",
                        style = MaterialTheme.typography.labelMedium,
                        color = T3Colors.Foreground,
                        fontWeight = FontWeight.SemiBold,
                    )
                    LazyColumn(
                        modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        items(info.checks) { check ->
                            val status = if (check.placeholder) "unavailable" else check.status
                            val dotColor = when (status) {
                                "success" -> T3Colors.Accent
                                "failure" -> T3Colors.Destructive
                                "neutral", "skipped" -> T3Colors.Muted
                                else -> T3Colors.Warning
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(T3Colors.SurfaceElevated)
                                    .border(1.dp, T3Colors.Border, RoundedCornerShape(8.dp))
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(dotColor),
                                )
                                Text(
                                    text = check.name,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = T3Colors.Foreground,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = status,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = dotColor,
                                )
                            }
                        }
                    }
                } else if (info.checksWarning == null) {
                    Text("No CI checks reported.", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                }
            }

            Button(
                onClick = {
                    runCatching {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(prUrl)))
                    }
                },
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = T3Colors.SurfaceElevated,
                    contentColor = T3Colors.Foreground,
                ),
            ) {
                Text("Open PR in Browser")
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}
