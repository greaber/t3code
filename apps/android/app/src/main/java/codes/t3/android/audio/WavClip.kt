package codes.t3.android.audio

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

// Playback and HTTP read only sizeBytes. Audio never goes to disk or into saved state.
internal class WavClip private constructor(val bytes: ByteArray, val sizeBytes: Int) {
    val durationSeconds = (sizeBytes - HEADER_BYTES + BYTE_RATE - 1) / BYTE_RATE

    companion object {
        const val SAMPLE_RATE = 16_000
        private const val BYTE_RATE = SAMPLE_RATE * Short.SIZE_BYTES
        private const val HEADER_BYTES = 44
        private const val MAX_BYTES = BYTE_RATE * 60 * 5

        suspend fun capture(
            stopped: () -> Boolean,
            onSecond: (Int) -> Unit,
            read: (ShortArray, Int) -> Int,
        ): WavClip {
            val wav = ByteBuffer.allocate(HEADER_BYTES + MAX_BYTES).order(ByteOrder.LITTLE_ENDIAN)
            wav.position(HEADER_BYTES)
            val pcm = wav.asShortBuffer()
            val samples = ShortArray(SAMPLE_RATE / 20)
            var emptyReads = 0
            while (pcm.hasRemaining() && !stopped()) {
                currentCoroutineContext().ensureActive()
                val count = read(samples, minOf(samples.size, pcm.remaining()))
                if (count < 0 || (count == 0 && emptyReads >= 150)) break
                if (count == 0) {
                    emptyReads++
                    delay(20)
                    continue
                }
                emptyReads = 0
                val before = pcm.position() / SAMPLE_RATE
                pcm.put(samples, 0, count)
                val seconds = pcm.position() / SAMPLE_RATE
                if (seconds != before) onSecond(seconds)
            }
            val length = pcm.position() * Short.SIZE_BYTES
            check(length > 0) { "No audio recorded" }
            wav.rewind()
            wav.put("RIFF".toByteArray()).putInt(36 + length).put("WAVEfmt ".toByteArray())
            wav.putInt(16).putShort(1).putShort(1).putInt(SAMPLE_RATE).putInt(BYTE_RATE)
            wav.putShort(2).putShort(16).put("data".toByteArray()).putInt(length)
            val size = HEADER_BYTES + length
            // A short clip can stay in the navigation stack. Avoid keeping a five-minute buffer for it.
            val bytes = if (size < wav.capacity() / 2) wav.array().copyOf(size) else wav.array()
            return WavClip(bytes, size)
        }
    }
}
