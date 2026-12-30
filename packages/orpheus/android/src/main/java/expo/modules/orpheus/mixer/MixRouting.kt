package expo.modules.orpheus.mixer

/** Keep at most two blocks queued while waiting for the next decoder. */
internal fun tailOnlyFrames(remaining: Long, queued: Long, blockSize: Int): Int {
    val needed = (2L * blockSize - queued).coerceAtLeast(0L)
    return minOf(remaining, needed, blockSize.toLong()).toInt()
}

/**
 * One transition, one output clock. Both decks can send post-fader audio to the same
 * returns, in either order. The host advances them once per block before limiting.
 */
internal class MixRouting(
    program: MixProgram,
    private val channels: Int,
    rate: Int,
    blockSize: Int,
) {
    private val automation = program.compile(rate)
    private val bands = FloatArray(3)
    private val filters = Array(MixSide.entries.size) { MixFilter(channels, rate) }
    private val hasSends = program.lanes.any {
        it.target == MixTarget.DELAY_SEND || it.target == MixTarget.REVERB_SEND
    }
    private val returns = if (hasSends) {
        MixReturns(channels, rate, (program.delayUs * rate / 1_000_000).toInt())
    } else null
    private val delay = FloatArray(if (hasSends) blockSize * channels else 0)
    private val room = FloatArray(delay.size)
    val tailFrames = if (hasSends) program.tailUs * rate / 1_000_000 else 0L
    private var releaseFrames = (rate / 20L).coerceAtLeast(1)
    private var freezeAt = Long.MAX_VALUE

    // Hold the outgoing automation at the cancellation point while the deck fader closes.
    fun cancel(position: Long, fadeFrames: Long) {
        freezeAt = position
        releaseFrames = fadeFrames.coerceAtLeast(1)
    }
    private val boundaries = program.lanes.flatMap { lane ->
        lane.points.map { (it.us * rate + 999_999) / 1_000_000 }
    }.distinct().sorted().toLongArray()

    // Do not skip short automation events that sit entirely inside one mixer block.
    fun blockLength(start: Long, requested: Int): Int {
        val index = boundaries.binarySearch(start)
        val next = if (index < 0) -index - 1 else index + 1
        if (next == boundaries.size) return requested
        return minOf(requested.toLong(), boundaries[next] - start).toInt()
    }

    fun process(
        side: MixSide,
        position: Long,
        samples: FloatArray,
        frames: Int,
        isolator: BandIsolator,
        baseBands: FloatArray,
        gainStart: Float,
        gainEnd: Float,
    ) {
        if (frames <= 0) return
        val start = minOf(position, freezeAt)
        val end = minOf(position + frames, freezeAt)
        bands[BandIsolator.LOW] = baseBands[BandIsolator.LOW] * automation.value(side, MixTarget.LOW, end)
        bands[BandIsolator.MID] = baseBands[BandIsolator.MID] * automation.value(side, MixTarget.MID, end)
        bands[BandIsolator.HIGH] = baseBands[BandIsolator.HIGH] * automation.value(side, MixTarget.HIGH, end)
        isolator.process(samples, frames, bands)
        filters[side.ordinal].process(
            samples, frames,
            automation.value(side, MixTarget.HIGH_PASS_HZ, start),
            automation.value(side, MixTarget.HIGH_PASS_HZ, end),
            automation.value(side, MixTarget.LOW_PASS_HZ, start),
            automation.value(side, MixTarget.LOW_PASS_HZ, end),
        )
        val trim = automation.value(side, MixTarget.GAIN, start)
        val trimStep = (automation.value(side, MixTarget.GAIN, end) - trim) / frames
        val echo = automation.value(side, MixTarget.DELAY_SEND, start)
        val echoStep = (automation.value(side, MixTarget.DELAY_SEND, end) - echo) / frames
        val reverb = automation.value(side, MixTarget.REVERB_SEND, start)
        val reverbStep = (automation.value(side, MixTarget.REVERB_SEND, end) - reverb) / frames
        val gainStep = (gainEnd - gainStart) / frames
        var i = 0
        for (frame in 0 until frames) {
            val level = trim + frame * trimStep
            val gain = gainStart + frame * gainStep
            for (channel in 0 until channels) {
                samples[i] *= level
                if (hasSends) {
                    val post = samples[i] * gain
                    delay[i] += post * (echo + frame * echoStep)
                    room[i] += post * (reverb + frame * reverbStep)
                }
                i++
            }
        }
    }

    /** remaining counts output frames through the end of the wet tail. */
    fun render(mix: FloatArray, frames: Int, remaining: Long) {
        val fx = returns ?: return
        for (frame in 0 until frames) {
            val offset = frame * channels
            for (channel in 0 until channels) {
                val i = offset + channel
                fx.add(channel, delay[i], 1f, 0f)
                fx.add(channel, room[i], 0f, 1f)
                delay[i] = 0f
                room[i] = 0f
            }
            val wet = ((remaining - frame).toFloat() / releaseFrames).coerceIn(0f, 1f)
            fx.renderFrame(mix, offset, wet)
        }
    }
}
