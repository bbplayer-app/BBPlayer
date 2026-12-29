package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixSide
import expo.modules.orpheus.mixer.MixTarget
import expo.modules.orpheus.mixer.TempoRamp
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToLong

/** Gen 8.3 candidate features. The same column order is used for training and playback. */
@UnstableApi
internal object ProgramFeatures {
    private const val SECOND = 1_000_000L

    private val selected = intArrayOf(
        FeatureSchema.OVERLAP_SEC, FeatureSchema.OVERLAP_BEATS, FeatureSchema.CUT_INTRO_SEC,
        FeatureSchema.TAIL_GRID_LEVEL, FeatureSchema.HEAD_GRID_LEVEL, FeatureSchema.BAR_MATCH,
        FeatureSchema.BPM_MEAN, FeatureSchema.BPM_DIFF_PCT, FeatureSchema.BEAT_CONF_MIN,
        FeatureSchema.A_PERC, FeatureSchema.B_PERC, FeatureSchema.CAMELOT_DIST, FeatureSchema.KEY_CONF_MIN,
        FeatureSchema.A_TAIL_FADE_SEC, FeatureSchema.B_HEAD_IS_SHARP, FeatureSchema.WIN_LOUD_JUMP_ABS_DB,
        FeatureSchema.FADED_ENERGY_BUMP_DB, FeatureSchema.WIN_VOCAL_A_MEAN, FeatureSchema.WIN_VOCAL_B_MEAN,
        FeatureSchema.ROUTED_VOCAL_OVERLAP_SEC, FeatureSchema.ROUTED_VOCAL_OVERLAP_MEAN,
    )

    val names: Array<String> = arrayOf(
        "entry_sec", "hold_sec", "out_fade_sec", "in_fade_sec", "fade_start_from_entry_sec",
        "cut_outro_sec", "speed_delta", "bass_swap_from_entry_sec", "bass_swap_fraction",
        "gain_knee_depth", "gain_knee_sec", "gain_midpoint_depth",
        "mid_depth", "mid_min_sec", "mid_midpoint_depth",
        "high_pass_peak_hz", "high_pass_knee_sec", "low_pass_min_hz", "low_pass_open_sec",
        "delay_peak", "delay_peak_sec", "delay_span_sec", "delay_interval_sec",
        "reverb_peak", "reverb_peak_sec", "reverb_span_sec", "wet_tail_sec",
        "tail_last_db", "tail_change_db", "head_first_db", "head_change_db", "edge_delta_db",
        "continuity_gap", "continuity_tail_loss", "continuity_collision",
    ) + selected.map { FeatureSchema.NAMES[it] }

    fun resolve(
        plan: TransitionPlanner.Plan,
        tail: TransitionFeatureResolver.SideProfile,
        head: TransitionFeatureResolver.SideProfile,
        cost: ContinuityCost?,
    ): DoubleArray {
        val a = tail.envelope?.takeIf { it.blockUs > 0 }
        val b = head.envelope?.takeIf { it.blockUs > 0 }
        val v4 = TransitionFeatureResolver.resolveEnvelope(
            plan, TransitionFeatureResolver.SideProfile(a), TransitionFeatureResolver.SideProfile(b),
            version = FeatureSchema.VERSION, includeGlobal = false,
        )
        // One frame per microsecond, matching MixPoint.us. Only deck A traverses the tempo ramp.
        val shape = plan.transitionShape(SECOND.toInt())
        val entry = shape.inOffsetFrames
        val end = shape.holdFrames + shape.fadeFrames
        val length = end - entry
        val swap = shape.bassSwapFrames.takeIf { it >= 0 }
        val tailEnd = plan.cutMs * 1000 + TempoRamp.outputToInput(
            end.toDouble(), plan.auxSpeed, TempoRamp.DURATION_MS * 1000.0,
        ).roundToLong()
        val headStart = plan.inStartMs * 1000
        val last = powerDb(a, tailEnd - SECOND)
        val first = powerDb(b, headStart)

        val program = plan.automation
        fun points(target: MixTarget, side: MixSide = MixSide.OUT) =
            program?.lanes?.firstOrNull { it.side == side && it.target == target }?.points.orEmpty()
        val gain = points(MixTarget.GAIN)
        // The last gain point mutes A. The preceding knee distinguishes an early duck from a sustained exit.
        val knee = gain.getOrNull(gain.lastIndex - 1)
        val mid = points(MixTarget.MID).minByOrNull { it.value }
        val highPass = points(MixTarget.HIGH_PASS_HZ)
        val lowPass = points(MixTarget.LOW_PASS_HZ, MixSide.IN)
        val delay = points(MixTarget.DELAY_SEND)
        val room = points(MixTarget.REVERB_SEND)
        val automation = program?.compile(48_000)
        fun midpointDepth(target: MixTarget): Double {
            if (length <= 0) return Double.NaN
            val frame = ((entry + length / 2) * 48_000.0 / SECOND).roundToLong()
            return 1.0 - (automation?.value(MixSide.OUT, target, frame) ?: 1f)
        }

        val result = DoubleArray(names.size)
        var index = 0
        fun add(value: Double?) {
            result[index++] = value?.takeIf { it.isFinite() } ?: Double.NaN
        }
        fun fromEntry(us: Long?) = us?.let { (it - entry) / 1e6 }

        add(entry / 1e6)
        add(shape.holdFrames / 1e6)
        add(shape.fadeFrames / 1e6)
        add(shape.inFadeFrames / 1e6)
        add(fromEntry(shape.holdFrames))
        add(plan.audioEndMs?.let { (it * 1000 - tailEnd).coerceAtLeast(0) / 1e6 })
        add(plan.auxSpeed - 1.0)
        add(fromEntry(swap))
        add(swap?.takeIf { length > 0 }?.let { (it - entry).toDouble() / length })

        // Absent controls have zero depth and no event time. All lane times are relative to B's entry.
        add(1.0 - (knee?.value ?: 1f))
        add(fromEntry(knee?.us))
        add(midpointDepth(MixTarget.GAIN))
        add(1.0 - (mid?.value ?: 1f))
        add(fromEntry(mid?.us))
        add(midpointDepth(MixTarget.MID))
        add(highPass.maxOfOrNull { it.value.toDouble() } ?: 0.0)
        add(fromEntry(highPass.getOrNull(1)?.us))
        add(lowPass.filter { it.value > 0 }.minOfOrNull { it.value.toDouble() } ?: 0.0)
        add(fromEntry(lowPass.lastOrNull()?.us))
        val echo = delay.maxByOrNull { it.value }
        add(echo?.value?.toDouble() ?: 0.0)
        add(fromEntry(echo?.us))
        add(delay.firstOrNull()?.let { (delay.last().us - it.us) / 1e6 })
        add(program?.delayUs?.takeIf { echo != null }?.div(1e6))
        val reverb = room.maxByOrNull { it.value }
        add(reverb?.value?.toDouble() ?: 0.0)
        add(fromEntry(reverb?.us))
        add(room.firstOrNull()?.let { (room.last().us - it.us) / 1e6 })
        add((program?.tailUs ?: 0L) / 1e6)

        add(last)
        add(last - powerDb(a, tailEnd - 2 * SECOND))
        add(first)
        add(powerDb(b, headStart + SECOND) - first)
        add(first - last)
        add(cost?.gap)
        val voices = v4[FeatureSchema.ROUTED_VOCAL_OVERLAP_MEAN].isFinite() &&
            a?.vocal != null && b?.vocal != null
        add(cost?.tailLoss?.takeIf { voices })
        add(cost?.collision?.takeIf { voices })
        if (!voices) {
            v4[FeatureSchema.ROUTED_VOCAL_OVERLAP_SEC] = Double.NaN
            v4[FeatureSchema.ROUTED_VOCAL_OVERLAP_MEAN] = Double.NaN
        }
        if (a == null || b == null) v4[FeatureSchema.FADED_ENERGY_BUMP_DB] = Double.NaN
        for (column in selected) add(v4[column])
        check(index == names.size)
        return result
    }

    /** One media second, weighting partial blocks by duration and requiring at least half coverage. */
    private fun powerDb(env: Envelope?, start: Long): Double {
        if (env == null) return Double.NaN
        val stop = minOf(start + SECOND, env.endUs)
        var i = ((start - env.startUs).coerceAtLeast(0) / env.blockUs).toInt()
        var power = 0.0
        var covered = 0L
        while (i in env.db.indices) {
            val block = env.blockStartUs(i)
            if (block >= stop) break
            val db = env.db[i++]
            if (!db.isFinite()) continue
            val width = minOf(stop, block + env.blockUs) - maxOf(start, block)
            power += width * 10.0.pow(db / 10.0)
            covered += width
        }
        return if (covered >= SECOND / 2) 10 * log10(power / covered) else Double.NaN
    }
}
