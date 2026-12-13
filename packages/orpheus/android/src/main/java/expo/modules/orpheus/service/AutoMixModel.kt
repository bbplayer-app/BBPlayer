package expo.modules.orpheus.service

import android.content.Context
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.LogTags

/** 从 assets 读学习型过渡模型；加载失败只记日志，调用方继续走旧规则 */
object AutoMixModel {
    private const val ASSET = "automix_model.json"

    fun load(context: Context): AutoMixScorer? {
        val scorer = runCatching {
            val text = context.assets.open(ASSET).bufferedReader().use { it.readText() }
            AutoMixScorer.fromJson(text)
        }.onFailure {
            NativeLog.warning(LogTags.AUDIO, "automix.model_load_failed", error = it)
        }.getOrNull()
        if (scorer == null) {
            NativeLog.warning(LogTags.AUDIO, "automix.model_unavailable")
        } else {
            NativeLog.info(
                LogTags.AUDIO,
                "automix.model_loaded",
                mapOf(
                    "model_generation" to scorer.generation,
                    "self_test_cases" to scorer.selfTestCases,
                    "max_diff" to scorer.selfTestMaxDiff,
                ),
            )
        }
        return scorer
    }
}
