import { getStorageUsageAsync } from '@bbplayer/native'
import { Orpheus } from '@bbplayer/orpheus'
import { Platform } from 'react-native'

import log from '@/utils/log'
import { storage } from '@/utils/mmkv'
import toast from '@/utils/toast'

const logger = log.extend('purgeLegacyPlaybackCache')

const PURGED_KEY = 'playback_cache_purged_v2_9_0'

/**
 * 2.8.2 写入的在线播放缓存在拿不到 30280 的歌上存的是 30216，2.9.0 回退到 30232，
 * 两者共用同一个缓存 key，续写会把不同的文件拼在一起，播到没缓存的位置就解析失败（#425）。
 * 升级后清一次在线播放缓存，已下载的音乐不受影响。
 */
export async function purgeLegacyPlaybackCache(): Promise<void> {
	// 坏缓存只出现在 Android 的 Media3 播放缓存里。iOS 没有在线播放缓存（clearPlaybackCache 是空实现），
	// 没有东西可清，也不该弹下面的提示
	if (Platform.OS !== 'android') return

	if (storage.getBoolean(PURGED_KEY)) return

	const isFreshInstall = storage.getBoolean('first_open') ?? true

	if (isFreshInstall) {
		storage.set(PURGED_KEY, true)

		return
	}

	let cachedBytes: number | undefined

	try {
		cachedBytes = (await getStorageUsageAsync()).musicCacheBytes
	} catch (error) {
		logger.warning('playback_cache.legacy_purge.usage_failed', {}, error)
	}

	if (cachedBytes === 0) {
		storage.set(PURGED_KEY, true)

		return
	}

	try {
		await Orpheus.clearPlaybackCache()
		storage.set(PURGED_KEY, true)

		logger.info('playback_cache.legacy_purge.done', {
			'storage.music_cache_bytes': cachedBytes,
		})

		toast.show('已清理旧版本的在线播放缓存', {
			description:
				'旧缓存会导致部分歌曲播放失败（报错 2000）。请彻底关闭应用（从最近任务中划掉）后重新打开',
			duration: 15_000,
		})
	} catch (error) {
		logger.error('playback_cache.legacy_purge.failed', {}, error)
	}
}
