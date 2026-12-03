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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import codes.t3.android.sync.PullRequestInfo
import codes.t3.android.sync.T3SyncManager
import codes.t3.android.ui.theme.T3Colors

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PullRequestSheet(
    envId: String,
    prUrl: String,
    prNumber: Int?,
    cwd: String?,
    syncManager: T3SyncManager,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    var loading by remember { mutableStateOf(true) }
    var info by remember { mutableStateOf<PullRequestInfo?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(envId, prUrl) {
        loading = true
        error = null
        runCatching { syncManager.fetchPullRequestInfo(envId, prUrl, cwd) }
            .onSuccess { info = it }
            .onFailure { error = it.message ?: "Could not load PR checks" }
        loading = false
    }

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

            if (loading) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(color = T3Colors.Accent, modifier = Modifier.size(28.dp))
                }
            } else if (error != null) {
                Text(error.orEmpty(), style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
            } else {
                val pr = info
                if (pr != null) {
                    if (!pr.headRef.isNullOrBlank()) {
                        Text(
                            text = "${pr.headRef} → ${pr.baseRef.orEmpty()}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = T3Colors.Muted,
                        )
                    }
                    if (pr.checks.isNotEmpty()) {
                        Text(
                            text = "CI Checks (${pr.checks.size})",
                            style = MaterialTheme.typography.labelMedium,
                            color = T3Colors.Foreground,
                            fontWeight = FontWeight.SemiBold,
                        )
                        LazyColumn(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            items(pr.checks) { check ->
                                val dotColor = when (check.status.lowercase()) {
                                    "passed", "success", "completed", "neutral" -> T3Colors.Accent
                                    "failed", "failure", "error", "timed_out" -> T3Colors.Destructive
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
                                        text = check.status,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = dotColor,
                                    )
                                }
                            }
                        }
                    } else {
                        Text("No CI checks reported.", style = MaterialTheme.typography.bodySmall, color = T3Colors.Muted)
                    }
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
