package expo.modules.orpheus.service

import kotlin.math.pow

/**
 * Beatmix 重叠窗里的人声 duck。两首都在唱时把上一首的中频压下去，
 * 深度只由对拍时的 vocalClash 决定：0.15 以下不压，0.75 以上压满 -6 dB。
 *
 * 混音（[expo.modules.orpheus.mixer.TransitionShape]）和特征提取必须共用这一份，
 * 否则模型学到的“有效重叠”和实际听到的声音会漂移。
 */
object VocalDuck {
    const val MAX_DB = -6.0
    private const val CLASH_FLOOR = 0.15
    private const val CLASH_RANGE = 0.6

    /** 0（不压）～1（压满） */
    fun amount(clash: Double?): Double =
        (((clash ?: 0.0) - CLASH_FLOOR) / CLASH_RANGE).coerceIn(0.0, 1.0)

    fun gainForClash(clash: Double?): Float =
        10.0.pow(MAX_DB * amount(clash) / 20.0).toFloat()

    /** Gen 8 通过自动化控制中频，避免再次衰减 */
    fun gain(plan: TransitionPlanner.Plan): Float =
        if (plan.automation == null && plan.mode == TransitionPlanner.Mode.BEAT_MIX) gainForClash(plan.vocalClash) else 1f
}
