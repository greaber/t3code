package codes.t3.android.audio

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaDataSource
import android.media.MediaRecorder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal suspend fun recordWav(
    context: Context,
    stopped: () -> Boolean,
    onSecond: (Int) -> Unit,
): WavClip = withContext(Dispatchers.IO) {
    check(context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
    val minBuffer = AudioRecord.getMinBufferSize(
        WavClip.SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
    )
    check(minBuffer > 0)
    val recorder = AudioRecord(
        MediaRecorder.AudioSource.MIC,
        WavClip.SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minBuffer, WavClip.SAMPLE_RATE / 2),
    )
    try {
        currentCoroutineContext().ensureActive()
        check(recorder.state == AudioRecord.STATE_INITIALIZED && !stopped())
        recorder.startRecording()
        check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        WavClip.capture(stopped, onSecond) { samples, count ->
            recorder.read(samples, 0, count, AudioRecord.READ_NON_BLOCKING)
        }
    } finally {
        recorder.release()
    }
}

internal class WavSource(private val clip: WavClip) : MediaDataSource() {
    override fun getSize() = clip.sizeBytes.toLong()
    override fun close() = Unit

    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position < 0 || position >= clip.sizeBytes) return -1
        val start = position.toInt()
        val count = minOf(size, clip.sizeBytes - start)
        clip.bytes.copyInto(buffer, offset, start, start + count)
        return count
    }
}
