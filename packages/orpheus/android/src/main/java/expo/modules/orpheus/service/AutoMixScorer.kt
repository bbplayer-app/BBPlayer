package expo.modules.orpheus.service

import androidx.media3.common.util.UnstableApi
import expo.modules.orpheus.mixer.MixProgram
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

/**
 * 端侧 LightGBM 推理：模型导出成扁平树数组（见 bench/train_ranker.py），这里只做遍历求和。
 *
 * 缺失值必须看 `default_left`：Kotlin 里 `Double.NaN <= x` 永远是 false，
 * 不能直接拿阈值比较，否则 LightGBM 的缺失分支会全部走反。
 */
class AutoMixScorer private constructor(
    private val trees: List<Tree>,
    val featureVersion: Int,
    private val beatMixAdjustment: BeatMixAdjustment?,
    private val structure: AutoMixScorer? = null,
    private val critic: MixCritic? = null,
    private val actor: MixActor? = null,
    private val prior: AutoMixScorer? = null,
) {
    private val usesProgramRanker get() = featureVersion == FeatureSchema.PROGRAM_VERSION
    private var exitThreshold: Double? = null
    private var mixWeights: DoubleArray? = null

    @UnstableApi
    internal fun program(
        plan: TransitionPlanner.Plan, tail: Envelope? = null, head: Envelope? = null,
        observe: ((ExitWindow) -> Unit)? = null,
    ): MixProgram? {
        if (generation in 80..81 || usesProgramRanker) return plan.automation
        if (generation !in 70..72) return null
        val base = MixPlanner.compose(plan) ?: return null
        exitThreshold?.let { return MixPlanner.adaptiveExit(plan, base, tail, head, it, observe) }
        val weights = mixWeights ?: return base
        return MixPlanner.options(plan, base).maxBy { option ->
            weights.indices.sumOf { weights[it] * option.features[it] }
        }.program
    }

    private val featureCount = if (prior != null) ProgramPool.names.size else FeatureSchema.names(featureVersion).size
    /** 模型代次（来自模型资产），过渡记录里用来区分是哪一版模型 */
    var generation: Int = 0
        private set

    var selfTestCases: Int = 0
        private set

    var selfTestMaxDiff: Double = 0.0
        private set

    private class Tree(
        val splitFeature: IntArray,
        val threshold: DoubleArray,
        val defaultLeft: BooleanArray,
        val leftChild: IntArray,
        val rightChild: IntArray,
        val leafValue: DoubleArray,
    )

    /** 模型没加载、维度不对或树结构损坏时返回 null，调用方回退旧规划器 */
    fun score(features: DoubleArray): Double? {
        if (generation in 80..81 || features.size != featureCount) return null
        critic?.let { return it.score(features) }
        if (actor != null) return structure?.score(features)
        var sum = 0.0
        for (tree in trees) {
            var node = 0
            while (tree.leftChild[node] >= 0) {
                val feature = tree.splitFeature[node]
                if (feature !in features.indices) return null
                val value = features[feature]
                val goLeft = if (value.isNaN()) tree.defaultLeft[node] else value <= tree.threshold[node]
                node = if (goLeft) tree.leftChild[node] else tree.rightChild[node]
                if (node !in tree.leftChild.indices) return null
            }
            sum += tree.leafValue[node]
        }
        return sum
    }

    /** 根模型自检只调用 score，专项只参与实际候选方案的评分。 */
    fun scorePlan(
        plan: TransitionPlanner.Plan,
        tail: TransitionFeatureResolver.SideProfile,
        head: TransitionFeatureResolver.SideProfile,
        features: DoubleArray = TransitionFeatureResolver.resolve(plan, tail, head, featureVersion),
    ): Double? {
        val base = score(features) ?: return null
        return adjustedScore(base, plan, tail, head)
    }

    private fun adjustedScore(
        base: Double,
        plan: TransitionPlanner.Plan,
        tail: TransitionFeatureResolver.SideProfile,
        head: TransitionFeatureResolver.SideProfile,
    ): Double? {
        val adjustment = beatMixAdjustment ?: return base
        if (plan.mode != TransitionPlanner.Mode.BEAT_MIX) return base
        val routed = TransitionFeatureResolver.resolve(plan, tail, head, FeatureSchema.VERSION)
        val delta = adjustment.delta(routed) ?: return null
        return (base + delta).takeIf { it.isFinite() }
    }

    data class ScoredPlan(
        val plan: TransitionPlanner.Plan,
        val features: DoubleArray,
        val score: Double,
        val bias: Double,
        val baseScore: Double,
        val continuity: ContinuityCost? = null,
        val actorControls: DoubleArray? = null,
    ) {
        val biasedScore: Double get() = score + bias
    }

    @UnstableApi
    internal fun select(
        raw: TransitionPlanner.Plan,
        tail: TransitionFeatureResolver.SideProfile,
        head: TransitionFeatureResolver.SideProfile,
        maxFadeMs: Long,
        biases: Map<String, Double> = emptyMap(),
        normalize: Boolean = true,
    ): Pair<List<TransitionPlanner.Plan>, List<ScoredPlan>> {
        if (prior != null) return ProgramPool.rank(this, prior, raw, tail, head, maxFadeMs, biases, normalize)
        if (structure != null) {
            // Preferences apply once to the timing choice. Compare only DSP variants of that timing.
            val structural = structure.select(raw, tail, head, maxFadeMs, biases)
            val anchor = structural.second.firstOrNull() ?: return structural
            if (anchor.plan.automation == null) return structural
            if (actor != null) {
                if (!ActorContext.supports(anchor.plan)) return structural
                val controls = actor.predict(ActorContext.resolve(anchor.plan, tail, head))
                val plan = ActorContext.apply(anchor.plan, controls)
                val cost = tail.envelope?.let { TransitionContinuity.create(it, head.envelope)?.measure(plan) }
                // Keep the structural ranking and score. Only the winning timing receives new DSP.
                val winner = anchor.copy(
                    plan = plan, features = ProgramFeatures.resolve(plan, tail, head, cost),
                    continuity = cost, actorControls = controls,
                )
                val candidates = structural.first.map { if (it === anchor.plan) plan else it }
                return candidates to (listOf(winner) + structural.second.drop(1))
            }
            requireNotNull(critic)
            val options = MixSearch.options(anchor.plan, tail, head)
            if (options.size == 1) return structural
            val ranked = options.map { option ->
                val score = critic.score(option.features)
                ScoredPlan(option.plan, option.features, score, 0.0, score, option.cost)
            }.sortedByDescending { it.score }
            return options.map { it.plan } to ranked
        }
        val a = tail.envelope
        val b = head.envelope
        if ((generation in 80..81 || usesProgramRanker) && a != null) {
            val continuity = if (generation != 80) TransitionContinuity.create(a, b) else null
            val programs = TransitionProgram.rank(
                raw, a, b, maxFadeMs, requireNotNull(exitThreshold),
                if (usesProgramRanker) emptyMap() else biases, continuity,
            )
            if (!usesProgramRanker) return programs.map { it.plan } to programs
            // Stable sort keeps 8.1 as the tie-breaker. Apply user preferences only once.
            val ranked = programs.map { entry ->
                val features = ProgramFeatures.resolve(entry.plan, tail, head, entry.continuity)
                entry.copy(
                    features = features, score = requireNotNull(score(features)),
                    baseScore = entry.score, bias = biases[entry.plan.mode.name] ?: 0.0,
                )
            }.sortedByDescending { it.biasedScore }
            return programs.map { it.plan } to ranked
        }
        val candidates = TransitionPlanner.candidates(
            raw, a?.beats, b?.beats, a?.key, b?.key, a?.vocal, b?.vocal, tailEnv = a, maxFadeMs = maxFadeMs,
        )
        return candidates to rank(candidates, tail, head, biases)
    }

    fun rank(
        candidates: List<TransitionPlanner.Plan>,
        tail: TransitionFeatureResolver.SideProfile,
        head: TransitionFeatureResolver.SideProfile,
        biases: Map<String, Double> = emptyMap(),
    ): List<ScoredPlan> {
        val ranked = candidates.mapNotNull { plan ->
            runCatching {
                val features = TransitionFeatureResolver.resolve(plan, tail, head, featureVersion)
                val base = score(features) ?: return@runCatching null
                val value = if (generation == 61) {
                    adjustedScore(base, plan, tail, head) ?: return@runCatching null
                } else base
                ScoredPlan(plan, features, value, biases[plan.mode.name] ?: 0.0, base)
            }.getOrNull()
        }.sortedByDescending { it.biasedScore }

        // Gen 6.2 preserves every Gen 5 mode slot, including user bias and stable ties.
        val beat = TransitionPlanner.Mode.BEAT_MIX
        if ((generation != 62 && generation !in 70..72) || ranked.firstOrNull()?.plan?.mode != beat) return ranked
        val beats = ranked.filter { it.plan.mode == beat }
        if (beats.size < 2) return ranked
        val reordered = beats.map { item ->
            val value = runCatching {
                adjustedScore(item.baseScore, item.plan, tail, head)
            }.getOrNull() ?: return ranked
            item.copy(score = value)
        }.sortedByDescending { it.biasedScore }.iterator()
        return ranked.map { if (it.plan.mode == beat) reordered.next() else it }
    }

    private class Term(val index: Int, val center: Double, val scale: Double, val weight: Double)

    private class BeatMixAdjustment(val intercept: Double, val limit: Double, val terms: List<Term>) {
        fun delta(features: DoubleArray): Double? {
            var sum = intercept
            for (term in terms) {
                val value = features[term.index]
                if (value.isNaN()) continue
                sum += term.weight * ((value - term.center) / term.scale)
            }
            if (!sum.isFinite()) return null
            return sum.coerceIn(-limit, limit)
        }
    }

    companion object {
        /** 纯 JVM 入口，端侧和电脑上的自检都走这里 */
        fun fromJson(text: String): AutoMixScorer? = runCatching {
            val root = JSONObject(text)
            val generation = if (root.has("generation")) root.exactInt("generation") else 0
            if (generation == 90 || generation in 100..103) {
                val base = root.getJSONObject("structure")
                require(base.exactInt("generation") == 84)
                val structure = requireNotNull(fromJson(base.toString()))
                if (generation in 100..103) {
                    val actor = MixActor.fromJson(root)
                    return AutoMixScorer(emptyList(), FeatureSchema.PROGRAM_VERSION, null, structure, actor = actor).also {
                        it.generation = generation
                        it.selfTestCases = structure.selfTestCases + 1
                        it.selfTestMaxDiff = maxOf(structure.selfTestMaxDiff, actor.selfTestMaxDiff)
                    }
                }
                val critic = requireNotNull(MixCritic.fromJson(text))
                return AutoMixScorer(emptyList(), FeatureSchema.PROGRAM_VERSION, null, structure, critic).also {
                    it.generation = generation
                    require(it.verifySelfTest(root.getJSONArray("self_test")))
                }
            }
            if (generation in 80..81) {
                require(root.length() == 3 && root.exactInt("program_version") == 1)
                val threshold = finiteNumber(root.get("exit_threshold"))
                require(threshold > 0 && threshold <= 1)
                return AutoMixScorer(emptyList(), FeatureSchema.VERSION, null).also {
                    it.generation = generation
                    it.exitThreshold = threshold
                }
            }
            val version = root.exactInt("feature_version")
            val usesProgramRanker = generation in 83..84 || generation == 134
            require(usesProgramRanker == (version == FeatureSchema.PROGRAM_VERSION))
            if (usesProgramRanker) require(root.exactInt("program_version") == 1)
            val count = root.exactInt("feature_count")
            val names = if (generation == 134) ProgramPool.names else FeatureSchema.names(version)
            if (count != names.size) return null
            val hasAdjustment = generation == 61 || generation == 62 || generation in 70..72
            if (version >= FeatureSchema.VERSION || hasAdjustment) root.checkNames(names)
            val adjustment = if (hasAdjustment) {
                require(version == FeatureSchema.LEGACY_VERSION)
                parseAdjustment(root.getJSONObject("beat_mix_adjustment"))
            } else {
                require(!root.has("beat_mix_adjustment"))
                null
            }
            val array = root.getJSONArray("trees")
            if (hasAdjustment || usesProgramRanker) {
                require(array.length() > 0 && root.getJSONArray("self_test").length() > 0)
            }
            val trees = ArrayList<Tree>(array.length())
            for (i in 0 until array.length()) {
                val tree = parseTree(array.getJSONObject(i))
                if (usesProgramRanker) {
                    require(tree.splitFeature.isNotEmpty())
                    for (node in tree.splitFeature.indices) {
                        if (tree.leftChild[node] < 0) {
                            require(tree.leafValue[node].isFinite())
                            continue
                        }
                        require(tree.splitFeature[node] in names.indices && tree.threshold[node].isFinite())
                        val children = (node + 1) until tree.splitFeature.size
                        require(tree.leftChild[node] in children && tree.rightChild[node] in children)
                    }
                }
                trees += tree
            }
            val prior = if (generation == 134) {
                val nested = root.getJSONObject("prior")
                // The embedded Gen 13 weights use the generation 84 format (56 features).
                require(nested.exactInt("generation") == 84)
                requireNotNull(fromJson(nested.toString()))
            } else null
            val scorer = AutoMixScorer(trees, version, adjustment, prior = prior)
            scorer.generation = generation
            if (generation == 72 || usesProgramRanker) {
                scorer.exitThreshold = finiteNumber(root.get("exit_threshold")).also { require(it > 0 && it <= 1) }
            } else {
                require(!root.has("exit_threshold"))
            }
            if (generation == 71) {
                val dsp = root.getJSONObject("mix_preference")
                dsp.checkNames(MixPlanner.featureNames)
                val weights = dsp.getJSONArray("weights")
                require(weights.length() == MixPlanner.featureNames.size)
                scorer.mixWeights = DoubleArray(weights.length()) { index ->
                    finiteNumber(weights.get(index)).also { require(abs(it) <= 10) }
                }
            } else {
                require(!root.has("mix_preference"))
            }
            if (!scorer.verifySelfTest(root.optJSONArray("self_test"))) return null
            scorer
        }.getOrNull()

        private fun JSONObject.checkNames(names: Array<String>) {
            val declared = getJSONArray("feature_names")
            require(declared.length() == names.size && names.indices.all { declared.get(it) == names[it] })
        }

        private fun finiteNumber(value: Any): Double {
            require(value is Number)
            return value.toDouble().also { require(it.isFinite()) }
        }

        private fun JSONObject.exactInt(key: String): Int {
            val value = finiteNumber(get(key))
            return value.toInt().also { require(it.toDouble() == value) }
        }

        private fun parseAdjustment(node: JSONObject): BeatMixAdjustment {
            require(node.length() == if (node.has("self_test")) 6 else 5)
            require(node.exactInt("feature_version") == FeatureSchema.VERSION)
            node.checkNames(FeatureSchema.NAMES)
            val intercept = finiteNumber(node.get("intercept"))
            val limit = finiteNumber(node.get("limit"))
            require(limit > 0.0)
            val raw = node.getJSONArray("terms")
            require(raw.length() in 1..FeatureSchema.NAMES.size)
            val used = mutableSetOf<Int>()
            val terms = List(raw.length()) { i ->
                val term = raw.getJSONObject(i)
                require(term.length() == 4)
                val index = FeatureSchema.NAMES.indexOf(term.get("name") as String)
                require(index >= 0 && used.add(index))
                val center = finiteNumber(term.get("center"))
                val scale = finiteNumber(term.get("scale"))
                require(scale > 0.0)
                Term(index, center, scale, finiteNumber(term.get("weight")))
            }
            val adjustment = BeatMixAdjustment(intercept, limit, terms)
            if (node.has("self_test")) {
                val cases = node.getJSONArray("self_test")
                for (i in 0 until cases.length()) {
                    val case = cases.getJSONObject(i)
                    require(case.length() == 2)
                    val values = case.getJSONArray("features")
                    require(values.length() == FeatureSchema.NAMES.size)
                    val features = DoubleArray(values.length()) { j ->
                        if (values.isNull(j)) Double.NaN else finiteNumber(values.get(j))
                    }
                    val expected = finiteNumber(case.get("delta"))
                    val actual = requireNotNull(adjustment.delta(features))
                    require(abs(actual - expected) <= 1e-6)
                }
            }
            return adjustment
        }

        private fun parseTree(node: JSONObject): Tree {
            val split = node.getJSONArray("split_feature").toIntArray()
            val threshold = node.getJSONArray("threshold").toDoubleArray()
            val defaultLeft = node.getJSONArray("default_left").toBooleanArray()
            val left = node.getJSONArray("left_child").toIntArray()
            val right = node.getJSONArray("right_child").toIntArray()
            val leaf = node.getJSONArray("leaf_value").toDoubleArray()
            val size = split.size
            require(
                threshold.size == size && defaultLeft.size == size &&
                    left.size == size && right.size == size && leaf.size == size,
            ) { "automix 树节点数组长度不一致" }
            return Tree(split, threshold, defaultLeft, left, right, leaf)
        }

        private fun AutoMixScorer.verifySelfTest(cases: JSONArray?): Boolean {
            if (cases == null || cases.length() == 0) return true
            var maxDiff = 0.0
            for (i in 0 until cases.length()) {
                val case = cases.getJSONObject(i)
                val raw = case.getJSONArray("features")
                val features = DoubleArray(raw.length()) { j ->
                    if (raw.isNull(j)) Double.NaN else raw.getDouble(j)
                }
                val expected = case.getDouble("score")
                val actual = score(features) ?: return false
                maxDiff = maxOf(maxDiff, abs(actual - expected))
            }
            selfTestCases = cases.length()
            selfTestMaxDiff = maxDiff
            return maxDiff <= 1e-3
        }

        private fun JSONArray.toIntArray(): IntArray = IntArray(length()) { getInt(it) }
        private fun JSONArray.toDoubleArray(): DoubleArray = DoubleArray(length()) { getDouble(it) }
        private fun JSONArray.toBooleanArray(): BooleanArray = BooleanArray(length()) { getBoolean(it) }
    }
}
