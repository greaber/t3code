package codes.t3.android.ui.components

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaPlayer
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.withResumed
import codes.t3.android.R
import codes.t3.android.audio.WavSource
import codes.t3.android.audio.recordWav
import codes.t3.android.protocol.AudioModel
import codes.t3.android.protocol.AudioPrompt
import codes.t3.android.ui.theme.T3Colors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

internal class ComposerAudio(
    private val scope: CoroutineScope,
    private val envId: String,
    private val destination: String,
) {
    private var capture: Job? = null
    private var stop: CompletableDeferred<Unit>? by mutableStateOf(null)
    private var player by mutableStateOf<MediaPlayer?>(null)
    private var recordingModel by mutableStateOf<AudioModel?>(null)
    var seconds by mutableIntStateOf(0)
        private set
    var prompt by mutableStateOf<AudioPrompt?>(null)
        private set

    val recording get() = stop != null
    val playing get() = player != null
    val hasAudio get() = recording || prompt != null

    fun canSubmit(model: AudioModel?) = !recording && (prompt == null || prompt?.model == model)

    fun start(context: Context, model: AudioModel) {
        if (hasAudio) return
        val signal = CompletableDeferred<Unit>()
        stop = signal
        recordingModel = model
        seconds = 0
        capture = scope.launch {
            try {
                val clip = recordWav(context, { signal.isCompleted }) { seconds = it }
                prompt = AudioPrompt(envId, destination, model, clip)
            } catch (e: Exception) {
                ensureActive()
                Toast.makeText(context, R.string.audio_record_failed, Toast.LENGTH_LONG).show()
            } finally {
                if (stop === signal) stop = null
            }
        }
    }

    fun stop() {
        stop?.complete(Unit)
        player?.release()
        player = null
    }

    fun discard() {
        capture?.cancel()
        stop()
        stop = null
        prompt?.onDiscard?.invoke()
        prompt = null
        recordingModel = null
    }

    fun stopIfChanged(model: AudioModel?) {
        if (recordingModel != model) stop()
    }

    fun preview(context: Context) {
        val clip = prompt?.clip ?: return
        fun failed() {
            stop()
            Toast.makeText(context, R.string.audio_play_failed, Toast.LENGTH_SHORT).show()
        }
        try {
            val playback = MediaPlayer()
            player = playback
            playback.setOnCompletionListener { if (player === it) stop() }
            playback.setOnErrorListener { failedPlayer, _, _ ->
                if (player === failedPlayer) failed()
                true
            }
            playback.setOnPreparedListener {
                if (player === it) {
                    try {
                        it.start()
                    } catch (_: IllegalStateException) {
                        failed()
                    }
                }
            }
            playback.setDataSource(WavSource(clip))
            playback.prepareAsync()
        } catch (_: Exception) {
            failed()
        }
    }
}

@Composable
internal fun rememberComposerAudio(envId: String, destination: String, model: AudioModel?): ComposerAudio =
    key(envId, destination) {
        val scope = rememberCoroutineScope()
        val audio = remember { ComposerAudio(scope, envId, destination) }
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { audio.stop() }
        LaunchedEffect(model) { audio.stopIfChanged(model) }
        DisposableEffect(audio) { onDispose { audio.discard() } }
        audio
    }

@Composable
internal fun RecordAudioButton(audio: ComposerAudio, model: AudioModel) = key(audio, model) {
    val context = LocalContext.current
    val keyboard = LocalSoftwareKeyboardController.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var requested by remember { mutableStateOf(false) }
    var granted by remember { mutableStateOf(false) }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (requested) {
            granted = allowed
            if (!allowed) {
                requested = false
                Toast.makeText(context, R.string.audio_permission, Toast.LENGTH_LONG).show()
            }
        }
    }
    LaunchedEffect(granted) {
        if (granted) lifecycle.withResumed {
            audio.start(context, model)
            requested = false
            granted = false
        }
    }
    IconButton(
        enabled = !requested,
        onClick = {
            keyboard?.hide()
            requested = true
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                granted = true
            } else {
                permission.launch(Manifest.permission.RECORD_AUDIO)
            }
        },
    ) {
        Icon(Icons.Outlined.Mic, stringResource(R.string.audio_record), tint = T3Colors.Accent)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun AudioPreview(audio: ComposerAudio, model: AudioModel?, sending: Boolean) {
    if (!audio.hasAudio) return
    val context = LocalContext.current
    val seconds = audio.prompt?.clip?.durationSeconds ?: audio.seconds
    val time = "%d:%02d".format(seconds / 60, seconds % 60)
    val controls = remember { BringIntoViewRequester() }
    LaunchedEffect(controls) { controls.bringIntoView() }
    Column(
        Modifier.bringIntoViewRequester(controls).fillMaxWidth().background(
            if (audio.recording) T3Colors.DestructiveSurface else T3Colors.SurfaceElevated,
            RoundedCornerShape(12.dp),
        ).padding(horizontal = 8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (!audio.recording && !sending) {
                IconButton(onClick = { if (audio.playing) audio.stop() else audio.preview(context) }) {
                    if (audio.playing) Icon(Icons.Outlined.Stop, stringResource(R.string.audio_stop_playback))
                    else Icon(Icons.Outlined.PlayArrow, stringResource(R.string.audio_play))
                }
            }
            Text(
                text = when {
                    audio.recording -> stringResource(R.string.audio_recording, time)
                    sending -> stringResource(R.string.audio_sending)
                    else -> stringResource(R.string.audio_ready, time)
                },
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.labelLarge,
                color = if (audio.recording) T3Colors.Destructive else T3Colors.Foreground,
            )
            if (audio.recording) {
                TextButton(onClick = audio::stop) { Text(stringResource(R.string.audio_stop)) }
            }
            if (!sending) {
                IconButton(onClick = audio::discard) {
                    Icon(Icons.Outlined.Delete, stringResource(R.string.audio_discard), tint = T3Colors.Muted)
                }
            }
        }
        if (!audio.recording && !audio.canSubmit(model)) {
            Text(
                stringResource(R.string.audio_model_changed),
                style = MaterialTheme.typography.bodySmall,
                color = T3Colors.Warning,
                modifier = Modifier.padding(bottom = 8.dp),
            )
        }
    }
}
