package expo.modules.orpheus.service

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
) {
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
        if (features.size != FeatureSchema.COUNT) return null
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

    companion object {
        /** 纯 JVM 入口，端侧和电脑上的自检都走这里 */
        fun fromJson(text: String): AutoMixScorer? = runCatching {
            val root = JSONObject(text)
            val version = root.optInt("feature_version", -1)
            val count = root.optInt("feature_count", -1)
            if (version != FeatureSchema.VERSION || count != FeatureSchema.COUNT) return null
            val array = root.getJSONArray("trees")
            val trees = ArrayList<Tree>(array.length())
            for (i in 0 until array.length()) {
                trees += parseTree(array.getJSONObject(i))
            }
            val scorer = AutoMixScorer(trees)
            scorer.generation = root.optInt("generation", 0)
            if (!scorer.verifySelfTest(root.optJSONArray("self_test"))) return null
            scorer
        }.getOrNull()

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
