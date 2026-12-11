package expo.modules.orpheus.service

/**
 * AutoMix 学习型规划器的定长特征契约。索引顺序就是训练和端侧推理的共同协议，
 * 任何增删、重排或语义变化都必须递增 [VERSION]。
 */
object FeatureSchema {
    const val VERSION = 1
    const val COUNT = 36

    const val IS_BEAT_MIX = 0
    const val IS_ECHO_OUT = 1
    const val IS_FADE_THEN_CUT = 2
    const val IS_CROSSFADE = 3
    const val OVERLAP_SEC = 4
    const val OVERLAP_BEATS = 5
    const val STRETCH_RATIO_ABS = 6
    const val IS_OCTAVE_FOLDED = 7
    const val CUT_OUTRO_SEC = 8
    const val CUT_INTRO_SEC = 9
    const val HAS_BASS_SWAP = 10
    const val WIN_VOCAL_OVERLAP_SEC = 11
    const val WIN_VOCAL_A_MEAN = 12
    const val WIN_VOCAL_B_MEAN = 13
    const val WIN_LOUD_JUMP_ABS_DB = 14
    const val WIN_ENERGY_BUMP_DB = 15
    const val GRID_ALIGN_ERR_MS = 16
    const val IS_PHRASE_ALIGNED = 17
    const val BPM_MEAN = 18
    const val BPM_DIFF_PCT = 19
    const val BEAT_CONF_MIN = 20
    const val BAR_MATCH = 21
    const val CAMELOT_DIST = 22
    const val KEY_CONF_MIN = 23
    const val A_TAIL_FADE_SEC = 24
    const val B_HEAD_IS_SHARP = 25
    const val A_PERC = 26
    const val B_PERC = 27
    const val MACRO_LOUD_DIFF_ABS_DB = 28
    const val EFFNET_COSINE_SIM = 29
    const val TAG_WEIGHTED_JACCARD = 30
    const val GENRE_ELEC_MIN = 31
    const val GENRE_ROCK_MAX = 32
    const val GENRE_BALLAD_MAX = 33
    const val A_BLOCK_MS = 34
    const val B_BLOCK_MS = 35

    val NAMES = arrayOf(
        "is_beat_mix",
        "is_echo_out",
        "is_fade_then_cut",
        "is_crossfade",
        "overlap_sec",
        "overlap_beats",
        "stretch_ratio_abs",
        "is_octave_folded",
        "cut_outro_sec",
        "cut_intro_sec",
        "has_bass_swap",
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

    fun blank(): DoubleArray = DoubleArray(COUNT) { Double.NaN }

    fun check(features: DoubleArray): DoubleArray {
        require(features.size == COUNT) { "feature size ${features.size}, expected $COUNT" }
        return features
    }
}
