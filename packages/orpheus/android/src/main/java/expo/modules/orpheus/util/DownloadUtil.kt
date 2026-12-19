package expo.modules.orpheus.util

import android.content.Context
import android.net.Uri
import androidx.core.net.toUri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.ContentMetadata
import androidx.media3.datasource.cache.ContentMetadataMutations
import androidx.media3.exoplayer.offline.Download
import androidx.media3.exoplayer.offline.DownloadManager
import androidx.media3.exoplayer.offline.DownloadNotificationHelper
import androidx.media3.exoplayer.scheduler.Requirements
import expo.modules.orpheus.OrpheusConfig
import expo.modules.orpheus.bilibili.BilibiliRepository
import expo.modules.orpheus.manager.AudioQualityInfo
import expo.modules.orpheus.manager.AudioQualityStore
import expo.modules.orpheus.manager.CachedUriManager
import expo.modules.orpheus.manager.DownloadCache
import expo.modules.orpheus.manager.DolbySupport
import expo.modules.orpheus.manager.DownloadQualityStore
import expo.modules.orpheus.manager.PlaybackCacheMetrics
import expo.modules.orpheus.network.BilibiliFallbackDataSource
import expo.modules.orpheus.network.BilibiliStreamUrls
import expo.modules.orpheus.telemetry.LogTags
import expo.modules.bbplayernative.telemetry.NativeLog
import expo.modules.orpheus.telemetry.OrpheusTelemetry
import expo.modules.orpheus.telemetry.PlaybackTracer
import expo.modules.orpheus.service.OrpheusDownloadService
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import io.sentry.SpanStatus

@UnstableApi
object DownloadUtil {
    private const val DEFAULT_MAX_PARALLEL_DOWNLOADS = 1
    private const val MIN_MAX_PARALLEL_DOWNLOADS = 1
    private const val MAX_MAX_PARALLEL_DOWNLOADS = 6

    private var downloadManager: DownloadManager? = null
    private var maxParallelDownloads = DEFAULT_MAX_PARALLEL_DOWNLOADS

    private var playerDataSourceFactory: DataSource.Factory? = null
    private var downloadDataSourceFactory: DataSource.Factory? = null

    private var downloadNotificationHelper: DownloadNotificationHelper? = null

    @Synchronized
    fun getDownloadManager(context: Context): DownloadManager {
        if (downloadManager == null) {
            val databaseProvider = StandaloneDatabaseProvider(context)
            downloadManager = DownloadManager(
                context,
                databaseProvider,
                DownloadCache.getStableCache(context),
                getDownloadDataSourceFactory(context),
                Executors.newFixedThreadPool(6)
            ).apply {
                maxParallelDownloads = this@DownloadUtil.maxParallelDownloads
                requirements = Requirements(0)
                addListener(object : DownloadManager.Listener {
                    // 所有删除路径（单个、批量、全部、清理未完成）最终都会走到这里
                    override fun onDownloadRemoved(downloadManager: DownloadManager, download: Download) {
                        DownloadQualityStore.remove(downloadCacheKeyOf(download.request.uri))
                    }
                })
            }
        }
        return downloadManager!!
    }

    @Synchronized
    fun setMaxParallelDownloads(context: Context, value: Int) {
        maxParallelDownloads = value.coerceIn(
            MIN_MAX_PARALLEL_DOWNLOADS,
            MAX_MAX_PARALLEL_DOWNLOADS
        )
        getDownloadManager(context).maxParallelDownloads = maxParallelDownloads
    }

    @Synchronized
    fun getPlayerDataSourceFactory(context: Context): DataSource.Factory {
        if (playerDataSourceFactory == null) {
            val downloadCache = DownloadCache.getStableCache(context)
            val lruCache = DownloadCache.getLruCache(context)

            val upstreamFactory = getUpstreamFactory(forPlayback = true, cache = lruCache)

            val cacheFactory = CacheDataSource.Factory()
                .setCache(lruCache)
                .setUpstreamDataSourceFactory(
                    PlaybackCacheMetrics.countingDataSourceFactory(upstreamFactory)
                )
                .setEventListener(PlaybackCacheMetrics.dataSourceEventListener)
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
                .setCacheKeyFactory { dataSpec ->
                    if (isBilibiliUri(dataSpec.uri)) {
                        playbackCacheKeyOf(dataSpec.uri)
                    } else {
                        dataSpec.key ?: dataSpec.uri.toString()
                    }
                }

            val downloadFactory = CacheDataSource.Factory()
                .setCache(downloadCache)
                .setUpstreamDataSourceFactory(cacheFactory)
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
                .setCacheWriteDataSinkFactory(null)
                .setCacheKeyFactory { dataSpec ->
                    if (isBilibiliUri(dataSpec.uri)) {
                        downloadCacheKeyOf(dataSpec.uri)
                    } else {
                        dataSpec.key ?: dataSpec.uri.toString()
                    }
                }

            val appContext = context.applicationContext
            playerDataSourceFactory = DataSource.Factory {
                DownloadCacheAwareDataSource(
                    appContext,
                    downloadFactory.createDataSource(),
                    cacheFactory.createDataSource(),
                )
            }
        }
        return playerDataSourceFactory!!
    }

    const val AUDIO_QUALITY_QUERY_PARAM = "q"

    /** 用户原本选的档位（q 可能因设备不支持杜比被降为 hires），只用于写音质记录 */
    private const val PREFERRED_QUALITY_QUERY_PARAM = "qp"

    /** 每首歌最近一次打开播放数据源时锁定的音质，key 为不带 q 参数的原始 URI */
    private val pinnedPlaybackQualities = ConcurrentHashMap<String, String>()

    fun isBilibiliUri(uri: Uri): Boolean = uri.scheme == "orpheus" && uri.host == "bilibili"

    /** 当前（或最近一次）播放这首歌时实际请求的音质；还没打开过则为 null */
    fun pinnedPlaybackQualityOf(uriString: String): String? = pinnedPlaybackQualities[uriString]

    /** 每首歌最近一次打开播放数据源时选的是不是下载缓存 */
    private val pinnedPlaybackSources = ConcurrentHashMap<String, Boolean>()

    fun pinnedPlaybackSourceIsDownloadOf(uriString: String): Boolean? = pinnedPlaybackSources[uriString]

    /** 每首歌最近一次打开播放数据源时实际读的 LRU 分区（已按设备能力降级后的 q） */
    private val pinnedCacheQualities = ConcurrentHashMap<String, String>()

    /** 清空锁定记录，[keep] 里的（通常是正在播放的歌）保留 */
    fun clearPinnedPlaybackQualities(keep: Set<String> = emptySet()) {
        pinnedPlaybackQualities.keys.retainAll(keep)
        pinnedPlaybackSources.keys.retainAll(keep)
        pinnedCacheQualities.keys.retainAll(keep)
    }

    /** 设备没有杜比解码能力时杜比按 Hi-Res 请求，见 [DolbySupport.isDolbyPlayable] */
    private fun playableQualityOf(preference: String): String {
        val normalized = AudioQualityStore.normalizePreference(preference)
        return if (normalized == AudioQualityStore.PREF_DOLBY && !DolbySupport.isDolbyPlayable()) {
            AudioQualityStore.PREF_HIRES
        } else {
            normalized
        }
    }

    private fun qualityParamOf(uri: Uri): String? =
        uri.getQueryParameter(AUDIO_QUALITY_QUERY_PARAM)?.let(AudioQualityStore::normalizePreference)

    private fun preferredQualityParamOf(uri: Uri): String? =
        uri.getQueryParameter(PREFERRED_QUALITY_QUERY_PARAM)?.let(AudioQualityStore::normalizePreference)

    /**
     * q 写实际请求的档位（已按设备能力降级），解析和缓存 key 都只认它，
     * 这样同一个 DataSource 前后两次解析不会因为设备能力变化（比如插拔 HDMI）请求到不同的流
     */
    private fun withQuality(uri: Uri, preference: String): Uri {
        val normalized = AudioQualityStore.normalizePreference(preference)
        val playable = playableQualityOf(normalized)
        val builder = stripQuality(uri).buildUpon().appendQueryParameter(AUDIO_QUALITY_QUERY_PARAM, playable)
        if (playable != normalized) builder.appendQueryParameter(PREFERRED_QUALITY_QUERY_PARAM, normalized)
        return builder.build()
    }

    /** 去掉 q 参数，得到前端传入的原始 URI（同时也是下载缓存的 key） */
    fun stripQuality(uri: Uri): Uri {
        if (!isBilibiliUri(uri)) return uri
        val names = uri.queryParameterNames
        if (AUDIO_QUALITY_QUERY_PARAM !in names && PREFERRED_QUALITY_QUERY_PARAM !in names) return uri
        val builder = uri.buildUpon().clearQuery()
        for (name in names) {
            if (name == AUDIO_QUALITY_QUERY_PARAM || name == PREFERRED_QUALITY_QUERY_PARAM) continue
            for (value in uri.getQueryParameters(name)) {
                builder.appendQueryParameter(name, value)
            }
        }
        return builder.build()
    }

    /**
     * 在线播放缓存（LRU）的 key。不同音质是不同的文件，必须分开缓存；
     * high 沿用不带后缀的旧 key，升级前缓存的内容（当时都是 high）还能继续命中
     */
    fun playbackCacheKeyOf(uriString: String, quality: String): String {
        val normalized = AudioQualityStore.normalizePreference(quality)
        return if (normalized == AudioQualityStore.PREF_HIGH) uriString else "$uriString|q=$normalized"
    }

    private fun playbackCacheKeyOf(uri: Uri): String =
        playbackCacheKeyOf(
            stripQuality(uri).toString(),
            qualityParamOf(uri) ?: playableQualityOf(GeneralStorage.getPreferredAudioQuality()),
        )

    /**
     * 现在开始播放这首歌时会读的那一档是否已完整缓存在 LRU 里：
     * 正在播放（已锁定档位）的直接查锁定时的分区，不再按现在的设备能力重新降级；
     * 否则按当前默认音质算。
     * 默认档位整批只算一次：杜比要查设备能力（AudioManager 的 binder 调用），
     * 逐首查会让大歌单在 JS 线程上卡住
     */
    fun filterFullyCachedForPlayback(uriStrings: List<String>): List<String> {
        val defaultQuality by lazy { playableQualityOf(GeneralStorage.getPreferredAudioQuality()) }
        return uriStrings.filter { uriString ->
            val quality = pinnedCacheQualities[uriString] ?: defaultQuality
            CachedUriManager.isFullyCached(playbackCacheKeyOf(uriString, quality))
        }
    }

    /**
     * 下载请求的 URI 固定记录发起时的音质，恢复下载时沿用同一档位
     */
    fun downloadRequestUriOf(url: String): Uri {
        val uri = url.toUri()
        if (!isBilibiliUri(uri)) return uri
        return withQuality(uri, GeneralStorage.getPreferredAudioQuality())
    }

    /**
     * 重试下载时原样沿用旧请求里已经定下的 q（和 qp），不再按现在的设备能力降级：
     * 下载缓存 key 不带档位，换档会把两种流的字节拼进同一个文件。
     * 升级前创建的下载 URI 里没有 q（见 [isLegacyDownloadRequest]），调用方应先清掉缓存，
     * 这里按 high 补上
     */
    fun downloadRetryUriOf(url: String, previousRequestUri: Uri?): Uri {
        val uri = url.toUri()
        if (!isBilibiliUri(uri)) return uri
        val quality = previousRequestUri?.getQueryParameter(AUDIO_QUALITY_QUERY_PARAM)
            ?: AudioQualityStore.PREF_HIGH
        val builder = stripQuality(uri).buildUpon().appendQueryParameter(AUDIO_QUALITY_QUERY_PARAM, quality)
        previousRequestUri?.getQueryParameter(PREFERRED_QUALITY_QUERY_PARAM)?.let {
            builder.appendQueryParameter(PREFERRED_QUALITY_QUERY_PARAM, it)
        }
        return builder.build()
    }

    /**
     * 下载缓存 key：B 站 URI 去掉定档参数后直接使用 URI 本身，保持与既有下载缓存兼容
     */
    fun downloadCacheKeyOf(uri: Uri): String = stripQuality(uri).toString()

    fun downloadCacheKeyOf(uriString: String): String = downloadCacheKeyOf(uriString.toUri())

    private fun isFullyCached(cache: Cache, cacheKey: String): Boolean = try {
        val contentLength = ContentMetadata.getContentLength(cache.getContentMetadata(cacheKey))
        contentLength != C.LENGTH_UNSET.toLong() &&
            contentLength > 0L &&
            cache.getCachedSpans(cacheKey).sumOf { it.length } >= contentLength
    } catch (e: Exception) {
        false
    }

    fun isFullyCachedInDownloadCache(context: Context, uriString: String): Boolean =
        isFullyCached(DownloadCache.getStableCache(context), downloadCacheKeyOf(uriString))


    @Synchronized
    private fun getDownloadDataSourceFactory(context: Context): DataSource.Factory {
        if (downloadDataSourceFactory == null) {
            downloadDataSourceFactory = getUpstreamFactory(
                forPlayback = false,
                cache = DownloadCache.getStableCache(context),
            )
        }
        return downloadDataSourceFactory!!
    }

    /**
     * 清掉这首歌当前档位的在线播放缓存（连同记录的流标识），下次打开会从头重新取流。
     * 用于续读时一直只能拿到另一条流、已缓存的部分没法接着用的情况
     */
    fun purgePlaybackCache(context: Context, uriString: String): String {
        // 和 open 时一样去掉定档参数再拼 key；档位优先用 open 时锁定的实际档位
        val uri = uriString.toUri()
        val baseUri = stripQuality(uri).toString()
        val quality = pinnedCacheQualities[baseUri]
            ?: playableQualityOf(qualityParamOf(uri) ?: GeneralStorage.getPreferredAudioQuality())
        val cacheKey = playbackCacheKeyOf(baseUri, quality)
        val cache = DownloadCache.getLruCache(context)
        synchronized(streamIdentityLock) {
            removeCachedStream(cache, cacheKey)
            // 被取消的旧加载关闭时还可能补提交一段字节，下次取流时再清一遍
            pendingPurges.add(cache to cacheKey)
        }
        return cacheKey
    }

    /**
     * 清缓存后还要在下次取流时再清一遍的 (缓存, key)，见 [purgePlaybackCache]。
     * 要带上缓存实例：同一首歌的在线播放 key 和下载 key 可能相同，不能让下载取流把它消费掉
     */
    private val pendingPurges = mutableSetOf<Pair<Cache, String>>()

    private fun removeCachedStream(cache: Cache, cacheKey: String) {
        cache.removeResource(cacheKey)
        // 有读写锁时 removeResource 只删 span、不删条目，元数据还在，要单独清掉流标识
        try {
            cache.applyContentMetadataMutations(
                cacheKey,
                ContentMetadataMutations().remove(STREAM_IDENTITY_METADATA_KEY),
            )
        } catch (e: Cache.CacheException) {
            NativeLog.warning(LogTags.STREAM, "stream.cache.purge_metadata_failed", emptyMap(), e)
        }
    }

    /** 升级前写入、没有记录流标识的缓存 */
    private const val LEGACY_STREAM_IDENTITY = "legacy"

    /**
     * 升级前创建、还没下完的下载（请求 URI 里没有 q）：那时取的流和现在不一定相同，
     * 已下载的部分没法接着用，重试前清掉下载缓存，从头重新下载
     */
    fun isLegacyDownloadRequest(requestUri: Uri): Boolean =
        isBilibiliUri(requestUri) && requestUri.getQueryParameter(AUDIO_QUALITY_QUERY_PARAM) == null

    /** 清掉这首歌的下载缓存（连同记录的流标识）。调用方要保证这个下载没有在跑 */
    fun purgeDownloadCache(context: Context, url: String) {
        val cache = DownloadCache.getStableCache(context)
        synchronized(streamIdentityLock) {
            removeCachedStream(cache, downloadCacheKeyOf(url))
        }
    }

    /** 缓存元数据里记录这个 key 已缓存的字节来自哪条流 */
    private const val STREAM_IDENTITY_METADATA_KEY = "orpheus_stream"

    /**
     * 续读时取到的流和缓存里已有的不是同一条（比如请求 Hi-Res 这次 B 站没给 flac，退回了普通音质）。
     * 不同流的字节不能拼进同一个缓存文件，否则文件会损坏
     */
    class StreamMismatchException(cacheKey: String, cached: String, resolved: String) :
        IOException("Resolved stream $resolved does not match cached stream $cached for $cacheKey")

    /**
     * 第一次写入时记下流标识；之后每次取流（续读、seek、重试）都和它比对，不一致就拒绝打开。
     *
     * 只要记过标识就必须一致，哪怕现在还没有已提交的字节：可能还有别的加载正在往这个 key 写，
     * 改掉标识就会让它写完的字节和后面另一条流的字节拼在一起。
     * 不用担心标识残留：缓存条目没有字节、也没人在写时会被 SimpleCache 整个删掉（连同元数据），
     * 主动清缓存时也会一起清掉标识
     */
    private fun checkStreamIdentity(cache: Cache, cacheKey: String, identity: String) {
        // 读、比对、写要原子：否则两个加载可能同时读到空标识，再各写各的
        synchronized(streamIdentityLock) {
            try {
                checkStreamIdentityLocked(cache, cacheKey, identity)
            } catch (e: Cache.CacheException) {
                // 缓存没初始化成功时 CacheDataSource 会绕过缓存直接读网络，不会写入，不用比对
                NativeLog.warning(
                    LogTags.STREAM,
                    "stream.cache.identity_unavailable",
                    mapOf("stream.cache_key" to cacheKey),
                    e,
                )
            }
        }
    }

    private val streamIdentityLock = Any()

    private fun checkStreamIdentityLocked(cache: Cache, cacheKey: String, identity: String) {
        if (pendingPurges.remove(cache to cacheKey)) removeCachedStream(cache, cacheKey)
        val cached = cache.getContentMetadata(cacheKey).get(STREAM_IDENTITY_METADATA_KEY, null as String?)
        if (cached == identity) return
        if (cached != null) {
            NativeLog.warning(
                LogTags.STREAM,
                "stream.cache.mismatch",
                mapOf(
                    "stream.cache_key" to cacheKey,
                    "stream.cached_identity" to cached,
                    "stream.resolved_identity" to identity,
                ),
            )
            throw StreamMismatchException(cacheKey, cached, identity)
        }
        // 没有标识却已经有字节：升级前写入的缓存（新写入总是先记标识再写字节）。
        // 2.8.2 起在拿不到所请求档位的歌上取的流和现在不一定相同（如 30216 / 30232），
        // 无从比对就只能当作不一致：不能在这里直接清，播放器可能已经按旧缓存解析了 sidx，
        // 接着读新流会错位。交给上层清缓存后从头重新加载（#425）
        if (cache.getCachedSpans(cacheKey).isNotEmpty()) {
            NativeLog.warning(
                LogTags.STREAM,
                "stream.cache.legacy_mismatch",
                mapOf(
                    "stream.cache_key" to cacheKey,
                    "stream.resolved_identity" to identity,
                ),
            )
            throw StreamMismatchException(cacheKey, LEGACY_STREAM_IDENTITY, identity)
        }
        // 还没记过标识的新 key：从现在起记下
        cache.applyContentMetadataMutations(
            cacheKey,
            ContentMetadataMutations().set(STREAM_IDENTITY_METADATA_KEY, identity),
        )
    }

    private fun getUpstreamFactory(forPlayback: Boolean, cache: Cache): DataSource.Factory {
        val httpDataSourceFactory = androidx.media3.datasource.okhttp.OkHttpDataSource.Factory(
            expo.modules.orpheus.network.OkHttpClientManager.okHttpClient
        )
            .setUserAgent(STREAM_UA)

        return ResolvingDataSource.Factory(
            DataSource.Factory { BilibiliFallbackDataSource(httpDataSourceFactory) },
            BilibiliResolver(forPlayback, cache)
        )
    }

    /**
     * 取这条流的总字节数。B 站不支持 HEAD，只能发 `Range: bytes=0-0`，
     * 从 `Content-Range: bytes 0-0/<total>` 里拿。镜像挨个试，全失败就返回 null，不影响播放。
     *
     * 音源校验用（见 [SourceVariant] / [AnalysisStore]）：同一个 cid 的源被替换时 B 站不给版本号，
     * 只有整文件长度能覆盖头/中/尾任意位置和等时长改动。
     */
    private fun probeContentLength(urls: List<String>): Long? {
        // 正常几十毫秒就回来了；镜像不响应就跳过，别把起播拖住
        for (url in urls.take(2)) {
            val length = runCatching {
                val request = okhttp3.Request.Builder()
                    .url(url)
                    .header("User-Agent", STREAM_UA)
                    .header("Referer", "https://www.bilibili.com/")
                    .header("Range", "bytes=0-0")
                    .build()
                val call = expo.modules.orpheus.network.OkHttpClientManager.okHttpClient.newCall(request)
                call.timeout().timeout(2, TimeUnit.SECONDS)
                call
                    .execute()
                    .use { response ->
                        if (!response.isSuccessful) return@use null
                        response.header("Content-Range")
                            ?.substringAfterLast('/')
                            ?.toLongOrNull()
                            ?: response.header("Content-Length")
                                ?.toLongOrNull()
                                ?.takeIf { response.code == 200 }
                    }
            }.onFailure {
                NativeLog.warning(LogTags.STREAM, "stream.length_probe_failed", mapOf("url" to url.take(120)), it)
            }.getOrNull()
            if (length != null && length > 0) return length
        }
        return null
    }

    private const val STREAM_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/155.0.0.0"

    @Synchronized
    fun getDownloadNotificationHelper(context: Context): DownloadNotificationHelper {
        if (downloadNotificationHelper == null) {
            downloadNotificationHelper =
                DownloadNotificationHelper(context, OrpheusDownloadService.CHANNEL_ID)
        }
        return downloadNotificationHelper!!
    }

    fun getReadOnlyCacheDataSource(context: Context): CacheDataSource {
        val cache = DownloadCache.getStableCache(context)
        return CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(null) // No upstream, only cache
            .setCacheReadDataSourceFactory(androidx.media3.datasource.FileDataSource.Factory())
            .setFlags(CacheDataSource.FLAG_BLOCK_ON_CACHE)
            .createDataSource()
    }

    /**
     * 播放器为每个 MediaPeriod 创建一个 DataSource，同一首歌的 seek、出错重试都复用它。
     * 第一次 open 时锁定「读下载缓存还是在线播放」以及在线播放的音质，之后不再看全局设置，
     * 否则切换音质后已经预加载的歌、或者正在下载完成的歌，会把两个不同文件的字节拼在一起。
     * 切换音质时由服务 stop + prepare 重建所有 MediaPeriod，新的 DataSource 才会用上新档位。
     */
    private class DownloadCacheAwareDataSource(
        private val context: Context,
        private val downloadDataSource: DataSource,
        private val fallbackDataSource: DataSource,
    ) : DataSource {
        private var activeDataSource: DataSource = downloadDataSource
        private var useDownload: Boolean? = null
        private var pinnedQuality: String? = null
        private var pinnedRequestUri: Uri? = null

        override fun addTransferListener(transferListener: TransferListener) {
            downloadDataSource.addTransferListener(transferListener)
            fallbackDataSource.addTransferListener(transferListener)
        }

        override fun open(dataSpec: DataSpec): Long {
            val uri = dataSpec.uri
            if (!isBilibiliUri(uri)) {
                activeDataSource = downloadDataSource
                return downloadDataSource.open(dataSpec)
            }
            val baseUri = stripQuality(uri).toString()
            val download = useDownload
                ?: isFullyCachedInDownloadCache(context, baseUri).also { useDownload = it }
            pinnedPlaybackSources[baseUri] = download
            if (download) {
                activeDataSource = downloadDataSource
                return downloadDataSource.open(dataSpec)
            }
            val quality = pinnedQuality
                ?: (qualityParamOf(uri) ?: AudioQualityStore.normalizePreference(GeneralStorage.getPreferredAudioQuality()))
                    .also { pinnedQuality = it }
            pinnedPlaybackQualities[baseUri] = quality
            // 降级结果也在第一次打开时定下来，之后 seek / 重试即使设备能力变了也读同一个流
            val requestUri = pinnedRequestUri ?: withQuality(uri, quality).also { pinnedRequestUri = it }
            qualityParamOf(requestUri)?.let { pinnedCacheQualities[baseUri] = it }
            activeDataSource = fallbackDataSource
            return fallbackDataSource.open(dataSpec.buildUpon().setUri(requestUri).build())
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            activeDataSource.read(buffer, offset, length)

        override fun getUri(): Uri? = activeDataSource.uri

        override fun getResponseHeaders(): Map<String, List<String>> =
            activeDataSource.responseHeaders

        override fun close() {
            activeDataSource.close()
        }
    }

    private class BilibiliResolver(
        private val forPlayback: Boolean,
        private val cache: Cache,
    ) : ResolvingDataSource.Resolver {
        override fun resolveDataSpec(dataSpec: DataSpec): DataSpec {
            val requestUri = dataSpec.uri
            if (isBilibiliUri(requestUri)) {
                // 记录、响度、遥测都按前端传入的原始 URI 存，q 参数只决定请求哪一档
                val uri = stripQuality(requestUri)
                val resolveSpan = if (forPlayback) PlaybackTracer.spanForResolve(uri.toString()) else null
                var resolveStatus = SpanStatus.INTERNAL_ERROR
                try {
                    val bvid = uri.getQueryParameter("bvid")
                    val cid = uri.getQueryParameter("cid")?.toLongOrNull()
                    // q 已经是降级后的档位，这里不再按设备能力重新判断，保证和缓存 key 一致
                    val requested = qualityParamOf(requestUri)
                        ?: playableQualityOf(GeneralStorage.getPreferredAudioQuality())
                    val preferred = preferredQualityParamOf(requestUri) ?: requested
                    val request = AudioQualityStore.requestFor(requested)
                    val resolved = BilibiliRepository.resolveAudioUrls(
                        bvid = bvid!!,
                        cid = cid,
                        audioQuality = request.audioQuality,
                        enableDolby = request.enableDolby,
                        enableHiRes = request.enableHiRes,
                        cookie = OrpheusConfig.bilibiliCookie,
                        parent = resolveSpan,
                    )
                    val urls = resolved.urls
                    // 播放侧只有开了智能过渡才做音源校验；下载侧照常记，之后播放下载文件时要用
                    val contentLength =
                        if (forPlayback && !GeneralStorage.isCrossfadeEnabled()) null
                        else probeContentLength(urls)
                    // 缓存 key 要和外层 CacheDataSource 的 key 工厂一致
                    val cacheKey = if (forPlayback) playbackCacheKeyOf(requestUri) else downloadCacheKeyOf(requestUri)
                    checkStreamIdentity(
                        cache,
                        cacheKey,
                        "${resolved.kind}:${resolved.streamId ?: resolved.codecs ?: "unknown"}",
                    )
                    val qualityInfo = AudioQualityInfo(
                        preferredQuality = preferred,
                        actualKind = resolved.kind,
                        actualStreamId = resolved.streamId,
                        codecs = resolved.codecs,
                        bandwidth = resolved.bandwidth,
                        contentLength = contentLength,
                        isFallback = AudioQualityStore.isFallback(preferred, resolved.kind, resolved.streamId),
                        isFromDownloadCache = false,
                        availableQualities = resolved.availableQualities,
                        qualityBandwidths = resolved.qualityBandwidths,
                    )
                    // 下载和播放可能是同一首歌，下载取到的流不能覆盖播放的，各存各的
                    if (!forPlayback) {
                        DownloadQualityStore.put(downloadCacheKeyOf(requestUri), qualityInfo)
                    }
                    if (forPlayback) {
                        OrpheusTelemetry.recordStream(
                            uri.toString(),
                            buildMap {
                                put("kind", resolved.kind)
                                resolved.streamId?.let { put("id", it) }
                                resolved.codecs?.let { put("codecs", it) }
                                resolved.bandwidth?.let { put("bandwidth", it) }
                                put("mirrors", urls.size)
                            },
                        )
                        AudioQualityStore.put(uri.toString(), qualityInfo)
                    }
                    // 在这里保存响度均衡数据，并且直接发一个事件，在 OrpheusMusicService 监听
                    val volume = resolved.volume
                    if (volume !== null) {
                        NativeLog.debug(
                            LogTags.LOUDNESS,
                            "audio.loudness.resolved",
                            mapOf(
                                "bilibili.bvid" to bvid,
                                "audio.integrated_loudness_lufs" to volume.measuredI,
                                "audio.true_peak_dbtp" to volume.measuredTp,
                            ),
                        )
                        LoudnessStorage.setLoudnessData(uri.toString(), volume.measuredI)
                        volume.measuredTp?.let { LoudnessStorage.setTruePeak(uri.toString(), it) }
                    }

                    val headers = HashMap(dataSpec.httpRequestHeaders)
                    headers["Referer"] = "https://www.bilibili.com/"

                    val resolvedSpec = dataSpec.buildUpon()
                        .setUri(urls.first().toUri())
                        .setCustomData(BilibiliStreamUrls(urls, uri.toString().takeIf { forPlayback }))
                        .setHttpRequestHeaders(headers)
                        .setKey(uri.toString())
                        .build()
                    resolveStatus = SpanStatus.OK
                    return resolvedSpec
                } catch (e: StreamMismatchException) {
                    throw e
                } catch (e: Exception) {
                    if (BilibiliRepository.isRequestCancelled(e)) {
                        resolveStatus = SpanStatus.CANCELLED
                        resolveSpan?.setData("bbplayer.cancelled", true)
                    } else {
                        if (forPlayback) OrpheusTelemetry.recordStream(uri.toString(), mapOf("kind" to "resolve_failed"))
                        // 播放器会重试，重试耗尽才会变成 onPlayerError
                        NativeLog.warning(
                            LogTags.STREAM,
                            "stream.resolve.failed",
                            mapOf(
                                "bilibili.bvid" to uri.getQueryParameter("bvid"),
                            ),
                            e,
                        )
                    }
                    throw IOException("Resolve Url Failed: ${e.message}", e)
                } finally {
                    PlaybackTracer.onResolveFinished(resolveSpan, resolveStatus)
                }
            }
            return dataSpec
        }
    }
}
