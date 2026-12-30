package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.BandIsolator
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.mixer.TempoRamp
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.roundToLong

/** Dry signal estimates on a 50 ms output grid. Zero denotes unavailable evidence. */
internal object SeamFeatures {
    private const val RATE = 48_000
    private const val STEP = 2_400L
    private const val SEC = 0.05
    private const val ENTRY = 20 // one second of context before B
    private const val FLOOR = -90.0

    val names: List<String> = listOf(
        "seam_skip_active_sec", "seam_skip_voice_sec", "seam_skip_attack_count",
        "seam_entry_active_before_sec", "seam_entry_rise_db",
        "seam_core_sec", "seam_core_rise_db", "seam_core_gain", "seam_core_margin_db",
        "seam_tail_voice_lost_sec", "seam_tail_attack_loss", "seam_tail_cut_active_sec",
        "seam_tail_last_voice_gain", "seam_active_gap_sec", "seam_attack_gap_sec",
        "seam_cross_sec", "seam_core_from_cross_sec", "seam_cross_step_db",
        "seam_cross_dip_db", "seam_cross_peak_db", "seam_cross_joint_sec",
        "seam_cross_phase_cycles", "seam_cross_attack_sync", "seam_cross_balance_db",
    )

    private fun Envelope.level(us: Long): Double {
        if (blockUs <= 0 || us < startUs || us >= endUs) return FLOOR
        val dbValue = db.getOrNull(((us - startUs) / blockUs).toInt()) ?: return FLOOR
        return if (dbValue.isFinite()) dbValue.toDouble().coerceIn(FLOOR, 6.0) else FLOOR
    }

    private fun Envelope.voice(us: Long): Double {
        val curve = vocal ?: return 0.0
        if (curve.hopUs <= 0) return 0.0
        return curve.at(us)?.takeIf { it.isFinite() }?.toDouble()?.coerceIn(0.0, 1.0) ?: 0.0
    }

    private fun power(db: Double, gain: Double): Double =
        if (db <= FLOOR || gain <= 0) 0.0 else gain * gain * 10.0.pow(db / 10)

    private fun ratio(a: Double, b: Double) =
        (10 * log10((a + 1e-9) / (b + 1e-9))).coerceIn(-36.0, 36.0)

    private fun phase(env: Envelope, us: Long): Double? {
        val grid = env.beats ?: return null
        if (grid.periodUs <= 0 || us !in grid.validFromUs..grid.validToUs) return null
        return (us - grid.firstBeatUs) / grid.periodUs
    }

    @UnstableApi
    fun resolve(
        plan: TransitionPlanner.Plan, tail: Envelope, head: Envelope?,
        handoff: HandoffFeatures,
    ): Pair<DoubleArray, DoubleArray> {
        val shape = plan.transitionShape(RATE)
        val automation = plan.automation?.compile(RATE)
        val entry = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val startUs = plan.inStartMs * 1000
        val ramp = TempoRamp.DURATION_MS * RATE / 1000.0
        fun tailUs(frame: Long): Long {
            val media = if (frame < 0) frame.toDouble() else TempoRamp.outputToInput(frame.toDouble(), plan.auxSpeed, ramp)
            return plan.cutMs * 1000 + (media * 1e6 / RATE).roundToLong()
        }
        fun lane(side: MixSide, target: MixTarget, frame: Long): Double =
            if (frame < 0) 1.0 else automation?.value(side, target, frame)?.toDouble() ?: 1.0

        // Keep the threshold relative to the retained intro, with an absolute silence gate.
        var peak = FLOOR
        for (i in 0 until 80) peak = maxOf(peak, head?.level(startUs + i * 50_000L + 25_000) ?: FLOOR)
        val gate = maxOf(-45.0, peak - 22)
        var skipped = 0.0
        var skippedVoice = 0.0
        var skippedAttacks = 0.0
        var preEntry = 0.0
        if (head != null && head.blockUs > 0) {
            var previous = FLOOR
            for (i in head.db.indices) {
                val from = head.blockStartUs(i)
                val to = minOf(startUs, head.endUs, from + head.blockUs)
                if (to <= from) break
                val level = head.level(from)
                if (level >= gate) {
                    val width = (to - from) / 1e6
                    skipped += width
                    skippedVoice += width * head.voice((from + to) / 2)
                    if (level - previous >= 6) skippedAttacks++
                    preEntry += (to - maxOf(from, startUs - 300_000)).coerceAtLeast(0) / 1e6
                }
                previous = level
            }
        }

        val span = ((end - entry).coerceIn(0, RATE * 30L) + STEP - 1) / STEP
        val size = ENTRY + maxOf(80, span.toInt() + 20)
        val a = DoubleArray(size)
        val b = DoubleArray(size)
        val vocal = DoubleArray(size)
        val bands = FloatArray(3)
        var voiceLost = 0.0
        var lastVoiceGain = 0.0
        var attackLoss = 0.0
        var cutActive = 0.0
        var core = -1
        var coreRise = 0.0
        var coreGain = 0.0
        var lastA = -1
        var firstB = -1
        var lastHit = -1
        var firstHit = -1
        var previousA = FLOOR
        var previousB = head?.level(startUs - 25_000) ?: FLOOR
        val entryRise = if (head != null && startUs - 25_000 >= head.startUs && startUs < head.endUs) {
            (head.level(startUs) - previousB).coerceIn(-36.0, 36.0)
        } else 0.0
        for (i in a.indices) {
            val frame = entry + (i - ENTRY) * STEP + STEP / 2
            val timeA = tailUs(frame)
            val dbA = tail.level(timeA)
            val dbB = if (i < ENTRY) FLOOR else head?.level(startUs + (i - ENTRY) * 50_000L + 25_000) ?: FLOOR
            val ga = if (frame < 0) 1.0 else shape.outgoingGain(frame) * lane(MixSide.OUT, MixTarget.GAIN, frame)
            val gb = shape.incomingGain(frame) * lane(MixSide.IN, MixTarget.GAIN, frame)
            a[i] = power(dbA, ga)
            b[i] = power(dbB, gb)
            val attackA = i > 0 && dbA >= -36 && dbA - previousA >= 5
            if (a[i] >= 1e-4) {
                lastA = i
                if (attackA) lastHit = i
            }
            if (i >= ENTRY) {
                val rise = dbB - previousB
                if (b[i] >= 1e-4 && firstB < 0) firstB = i
                if (b[i] >= 1e-4 && firstHit < 0 && rise >= 5) firstHit = i
                // Prefer the first clear attack. For a sustained opening retain its first strong block.
                if (i < ENTRY + 80 && dbB >= maxOf(-40.0, peak - 10) &&
                    (core < 0 || coreRise < 5 && rise >= 5)) {
                    core = i
                    coreRise = rise.coerceIn(0.0, 36.0)
                    coreGain = gb
                }
                previousB = dbB
            }
            // Include the first second discarded after A stops, even on a hard cut.
            if (dbA >= -40 && frame < end + RATE) {
                if (frame >= end) cutActive += SEC
                if (attackA) attackLoss += (1 - ga).coerceIn(0.0, 1.0)
                val voice = tail.voice(timeA)
                vocal[i] = voice
                if (voice > 0) {
                    shape.outgoingBands(frame, bands)
                    val mid = (ga * bands[BandIsolator.MID] * lane(MixSide.OUT, MixTarget.MID, frame)).coerceIn(0.0, 1.0)
                    voiceLost += voice * (1 - mid) * SEC
                    if (voice >= 0.5) lastVoiceGain = mid
                }
            }
            previousA = dbA
        }

        val details = handoff.measure(a, b, vocal, ENTRY, ENTRY + span.toInt(), firstB)
        // Split where assigning earlier power to A and later power to B maximizes retained energy.
        var cross = ENTRY
        var balance = 0.0
        var best = 0.0
        for (i in ENTRY until ENTRY + span.toInt()) {
            if (firstB < 0) break
            balance += a[i] - b[i]
            if (balance > best) {
                best = balance
                cross = i + 1
            }
        }
        var before = 0.0
        var after = 0.0
        var low = Double.MAX_VALUE
        var high = 0.0
        var joint = 0.0
        var sync = 0.0
        var aa = 0.0
        var bb = 0.0
        for (i in cross - 10 until cross + 10) {
            val total = a[i] + b[i]
            if (i < cross) before += total else after += total
            low = minOf(low, total)
            high = maxOf(high, total)
            if (a[i] >= 1e-4 && b[i] >= 1e-4) joint += SEC
            val da = (a[i] - a[i - 1]).coerceAtLeast(0.0)
            val db = (b[i] - b[i - 1]).coerceAtLeast(0.0)
            sync += da * db
            aa += da * da
            bb += db * db
        }
        val offset = cross - ENTRY
        val pa = phase(tail, tailUs(entry + offset * STEP))
        val pb = head?.let { phase(it, startUs + offset * 50_000L) }
        val phaseError = if (pa != null && pb != null) abs(pa - pb - round(pa - pb)) else 0.0
        val mean = (before + after) / 20
        val result = doubleArrayOf(
            skipped, skippedVoice, skippedAttacks, preEntry, entryRise,
            if (core >= 0) (core - ENTRY + 0.5) * SEC else 0.0, coreRise, coreGain,
            if (core >= 0) ratio(b[core], a[core]) else 0.0,
            voiceLost, attackLoss, cutActive, lastVoiceGain,
            if (lastA >= 0 && firstB >= 0) (firstB - lastA - 1) * SEC else 0.0,
            if (lastHit >= 0 && firstHit >= 0) (firstHit - lastHit) * SEC else 0.0,
            offset * SEC, if (core >= 0) (core - cross + 0.5) * SEC else 0.0,
            ratio(after, before), ratio(mean, low), ratio(high, mean), joint,
            phaseError, if (aa * bb > 0) sync / kotlin.math.sqrt(aa * bb) else 0.0,
            ratio(b[cross], a[cross]),
        )
        check(result.size == names.size)
        // No audible B means no measured crossover. Preserve the independent tail losses.
        if (firstB < 0) result.fill(0.0, names.indexOf("seam_cross_sec"))
        for (i in result.indices) if (!result[i].isFinite()) result[i] = 0.0
        return result to details
    }
}
