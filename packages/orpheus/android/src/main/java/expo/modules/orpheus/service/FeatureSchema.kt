package expo.modules.orpheus.service

/**
 * AutoMix 学习型规划器的定长特征契约。索引顺序就是训练和端侧推理的共同协议，
 * 任何增删、重排或语义变化都必须递增 [VERSION]。
 */
object FeatureSchema {
    const val LEGACY_VERSION = 3
    const val LEGACY_COUNT = 37
    const val PROGRAM_VERSION = 5
    const val VERSION = 4
    const val COUNT = 38

    const val IS_BEAT_MIX = 0
    const val IS_ECHO_OUT = 1
    const val IS_FADE_THEN_CUT = 2
    const val IS_CROSSFADE = 3
    const val IS_HARD_CUT = 4
    const val IS_FADE_IN = 5
    const val OVERLAP_SEC = 6
    const val OVERLAP_BEATS = 7
    const val STRETCH_RATIO_ABS = 8
    const val IS_OCTAVE_FOLDED = 9
    const val CUT_OUTRO_SEC = 10
    const val CUT_INTRO_SEC = 11
    const val WIN_VOCAL_OVERLAP_SEC = 12
    const val WIN_VOCAL_A_MEAN = 13
    const val WIN_VOCAL_B_MEAN = 14
    const val WIN_LOUD_JUMP_ABS_DB = 15
    const val WIN_ENERGY_BUMP_DB = 16
    const val GRID_ALIGN_ERR_MS = 17
    const val IS_PHRASE_ALIGNED = 18
    const val BPM_MEAN = 19
    const val BPM_DIFF_PCT = 20
    const val BEAT_CONF_MIN = 21
    const val BAR_MATCH = 22
    const val CAMELOT_DIST = 23
    const val KEY_CONF_MIN = 24
    const val A_TAIL_FADE_SEC = 25
    const val B_HEAD_IS_SHARP = 26
    const val A_PERC = 27
    const val B_PERC = 28
    const val MACRO_LOUD_DIFF_ABS_DB = 29
    const val EFFNET_COSINE_SIM = 30
    const val TAG_WEIGHTED_JACCARD = 31
    const val GENRE_ELEC_MIN = 32
    const val GENRE_ROCK_MAX = 33
    const val GENRE_BALLAD_MAX = 34
    const val A_BLOCK_MS = 35
    const val B_BLOCK_MS = 36

    // v4 沿用公共槽位，替换未计增益的重叠、固定为零的误差和分析块大小。
    const val ROUTED_VOCAL_OVERLAP_SEC = 12
    const val FADED_ENERGY_BUMP_DB = 16
    const val MAX_BEAT_DRIFT_MS = 17
    const val TAIL_GRID_LEVEL = 18
    const val HEAD_GRID_LEVEL = 35
    const val DENSITY_OVERLAP = 36
    const val ROUTED_VOCAL_OVERLAP_MEAN = 37

    val LEGACY_NAMES = arrayOf(
        "is_beat_mix",
        "is_echo_out",
        "is_fade_then_cut",
        "is_crossfade",
        "is_hard_cut",
        "is_fade_in",
        "overlap_sec",
        "overlap_beats",
        "stretch_ratio_abs",
        "is_octave_folded",
        "cut_outro_sec",
        "cut_intro_sec",
        "win_vocal_overlap_sec",
        "win_vocal_a_mean",
        "win_vocal_b_mean",
        "win_loud_jump_abs_db",
        "win_energy_bump_db",
        "grid_align_err_ms",
        "is_phrase_aligned",
        "bpm_mean",
        "bpm_diff_pct",
        "beat_conf_min",
        "bar_match",
        "camelot_dist",
        "key_conf_min",
        "a_tail_fade_sec",
        "b_head_is_sharp",
        "a_perc",
        "b_perc",
        "macro_loud_diff_abs_db",
        "effnet_cosine_sim",
        "tag_weighted_jaccard",
        "genre_elec_min",
        "genre_rock_max",
        "genre_ballad_max",
        "a_block_ms",
        "b_block_ms",
    )

    val NAMES = (LEGACY_NAMES + "routed_vocal_overlap_mean").apply {
        this[ROUTED_VOCAL_OVERLAP_SEC] = "routed_vocal_overlap_sec"
        this[FADED_ENERGY_BUMP_DB] = "faded_energy_bump_db"
        this[MAX_BEAT_DRIFT_MS] = "max_beat_drift_ms"
        this[TAIL_GRID_LEVEL] = "tail_grid_level"
        this[HEAD_GRID_LEVEL] = "head_grid_level"
        this[DENSITY_OVERLAP] = "density_overlap"
    }

    fun names(version: Int): Array<String> = when (version) {
        LEGACY_VERSION -> LEGACY_NAMES
        VERSION -> NAMES
        PROGRAM_VERSION -> ProgramFeatures.names
        else -> error("Unknown AutoMix feature version $version")
    }
}
