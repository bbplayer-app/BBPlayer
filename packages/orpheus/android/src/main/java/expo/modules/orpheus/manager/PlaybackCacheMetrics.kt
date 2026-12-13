package expo.modules.orpheus.manager

import android.content.Context
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheEvictor
import androidx.media3.datasource.cache.CacheSpan
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import expo.modules.orpheus.model.PlaybackCacheStats
import java.util.concurrent.atomic.LongAdder

/**
 * Media3 在线播放 LRU 缓存的运行统计。
 *
 * 计数在播放数据源的读路径上累加，随进程存活；重置或清空缓存后从 0 开始。
 * 命中率按字节计算，比按请求次数更能反映实际节省的流量。
 */
@UnstableApi
object PlaybackCacheMetrics {
    private const val PREFS_NAME = "orpheus_playback_cache_stats"
    private const val KEY_HIT_BYTES = "hit_bytes"
    private const val KEY_HIT_COUNT = "hit_count"
    private const val KEY_NETWORK_BYTES = "network_bytes"
    private const val KEY_IGNORED_COUNT = "ignored_count"
    private const val KEY_EVICTED_BYTES = "evicted_bytes"
    private const val KEY_EVICTION_COUNT = "eviction_count"
    private const val KEY_STARTED_AT = "started_at"

    private val hitBytes = LongAdder()
    private val hitCount = LongAdder()
    private val networkBytes = LongAdder()
    private val ignoredCount = LongAdder()
    private val evictedBytes = LongAdder()
    private val evictionCount = LongAdder()

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var startedAtEpochMs = 0L

    /**
     * 载入上次进程落盘的累计值。
     *
     * 必须在读取统计前调用；重复调用是安全的，后启动的增量会叠加在已载入的累计值上。
     */
    @Synchronized
    fun initialize(context: Context) {
        if (appContext != null) return

        val app = context.applicationContext
        val prefs = prefs(app)
        hitBytes.add(prefs.getLong(KEY_HIT_BYTES, 0))
        hitCount.add(prefs.getLong(KEY_HIT_COUNT, 0))
        networkBytes.add(prefs.getLong(KEY_NETWORK_BYTES, 0))
        ignoredCount.add(prefs.getLong(KEY_IGNORED_COUNT, 0))
        evictedBytes.add(prefs.getLong(KEY_EVICTED_BYTES, 0))
        evictionCount.add(prefs.getLong(KEY_EVICTION_COUNT, 0))

        val storedStart = prefs.getLong(KEY_STARTED_AT, 0)
        startedAtEpochMs = if (storedStart > 0) storedStart else System.currentTimeMillis()
        appContext = app

        if (storedStart <= 0) {
            prefs.edit().putLong(KEY_STARTED_AT, startedAtEpochMs).apply()
        }
    }

    /** 挂在播放 LRU 的 CacheDataSource 上；只有这个实例的读取会计入统计。 */
    val dataSourceEventListener = object : CacheDataSource.EventListener {
        override fun onCachedBytesRead(cacheSize: Long, bytesRead: Long) {
            if (bytesRead <= 0) return
            hitBytes.add(bytesRead)
            hitCount.increment()
        }

        override fun onCacheIgnored(reason: Int) {
            ignoredCount.increment()
        }
    }

    /**
     * 包一层上游数据源，统计缓存未命中、真正走网络的字节数。
     *
     * 只包播放 LRU 的上游，不碰下载缓存和拆包接口里的直接请求。
     */
    fun countingDataSourceFactory(factory: DataSource.Factory): DataSource.Factory =
        DataSource.Factory { CountingDataSource(factory.createDataSource()) }

    /** LRU 驱逐策略仍交给 Media3，这里只统计它删掉的字节数。 */
    fun trackingEvictor(maxBytes: Long): CacheEvictor = TrackingLruCacheEvictor(maxBytes)

    fun snapshot(cache: Cache, maxSizeBytes: Long): PlaybackCacheStats {
        val stats = PlaybackCacheStats().apply {
            cacheSizeBytes = cache.cacheSpace
            this.maxSizeBytes = maxSizeBytes
            entryCount = cache.keys.size
            this.startedAtEpochMs = PlaybackCacheMetrics.startedAtEpochMs
            this.hitBytes = PlaybackCacheMetrics.hitBytes.sum()
            this.hitCount = PlaybackCacheMetrics.hitCount.sum()
            this.networkBytes = PlaybackCacheMetrics.networkBytes.sum()
            cacheIgnoredCount = PlaybackCacheMetrics.ignoredCount.sum()
            this.evictedBytes = PlaybackCacheMetrics.evictedBytes.sum()
            evictionCount = PlaybackCacheMetrics.evictionCount.sum()
        }
        flush()
        return stats
    }

    fun reset() {
        hitBytes.reset()
        hitCount.reset()
        networkBytes.reset()
        ignoredCount.reset()
        evictedBytes.reset()
        evictionCount.reset()
        startedAtEpochMs = System.currentTimeMillis()
        flush()
    }

    /** 把当前累计值写入 SharedPreferences；进程被杀前至少会经历一次退后台。 */
    fun flush() {
        val context = appContext ?: return
        prefs(context)
            .edit()
            .putLong(KEY_HIT_BYTES, hitBytes.sum())
            .putLong(KEY_HIT_COUNT, hitCount.sum())
            .putLong(KEY_NETWORK_BYTES, networkBytes.sum())
            .putLong(KEY_IGNORED_COUNT, ignoredCount.sum())
            .putLong(KEY_EVICTED_BYTES, evictedBytes.sum())
            .putLong(KEY_EVICTION_COUNT, evictionCount.sum())
            .putLong(KEY_STARTED_AT, startedAtEpochMs)
            .apply()
    }

    private fun onNetworkBytesRead(bytes: Long) {
        if (bytes > 0) networkBytes.add(bytes)
    }

    private fun onEvicted(bytes: Long) {
        if (bytes <= 0) return
        evictedBytes.add(bytes)
        evictionCount.increment()
    }

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private class CountingDataSource(private val upstream: DataSource) :
        DataSource by upstream {
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            val read = upstream.read(buffer, offset, length)
            onNetworkBytesRead(read.toLong())
            return read
        }
    }

    /**
     * Media3 的 LRU 驱逐发生在这几个回调里，`cacheSpace` 的差值就是本次驱逐的字节数。
     *
     * 清空缓存、按曲目移除这类显式删除也会触发 onSpanRemoved，但不会经过这里的
     * before/after 采样，所以不会被算成「淘汰」。
     */
    private class TrackingLruCacheEvictor(maxBytes: Long) : CacheEvictor {
        private val delegate = LeastRecentlyUsedCacheEvictor(maxBytes)

        override fun requiresCacheSpanTouches(): Boolean =
            delegate.requiresCacheSpanTouches()

        override fun onCacheInitialized() = delegate.onCacheInitialized()

        override fun onStartFile(
            cache: Cache,
            key: String,
            length: Long,
            lastTouchTimestamp: Long,
        ) {
            trackEviction(cache) {
                delegate.onStartFile(cache, key, length, lastTouchTimestamp)
            }
        }

        override fun onSpanAdded(cache: Cache, span: CacheSpan) {
            trackEviction(cache) { delegate.onSpanAdded(cache, span) }
        }

        override fun onSpanRemoved(cache: Cache, span: CacheSpan) =
            delegate.onSpanRemoved(cache, span)

        override fun onSpanTouched(cache: Cache, oldSpan: CacheSpan, newSpan: CacheSpan) {
            trackEviction(cache) { delegate.onSpanTouched(cache, oldSpan, newSpan) }
        }

        private inline fun trackEviction(cache: Cache, block: () -> Unit) {
            val before = cache.cacheSpace
            block()
            onEvicted(before - cache.cacheSpace)
        }
    }
}
