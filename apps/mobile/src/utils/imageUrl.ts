import { Orpheus } from '@bbplayer/orpheus'

import type { Track } from '@/types/core/media'

const BILIBILI_IMAGE_CDN = /^https?:\/\/i[0-2]\.hdslb\.com\/bfs\//

/**
 * 利用 b 站的 cdn 参数，缩放图片，避免因为尺寸过大导致 Glide（expo-image）报错
 */
export function resolveBilibiliImageUrl(
	url: string | null | undefined,
	maxSize = 800,
): string | null | undefined {
	if (!url) return url

	const secureUrl = url.startsWith('http:')
		? url.replace('http:', 'https:')
		: url

	if (!BILIBILI_IMAGE_CDN.test(secureUrl)) return secureUrl

	if (secureUrl.includes('@')) return secureUrl

	return `${secureUrl}@${maxSize}w_${maxSize}h`
}

/**
 * 尝试获取本地已下载的封面 URI，如果不存在则返回原始 coverUrl。
 */
export function resolveTrackCover(
	uniqueKey: string | undefined,
	remoteCoverUrl: string | null | undefined,
	sourceKey?: string,
	sourceCoverUrl?: string | null,
): string | null | undefined {
	if (!uniqueKey) return remoteCoverUrl

	// 独立片段与源曲共用下载，但可以单独设置封面。
	if (
		sourceKey &&
		sourceKey !== uniqueKey &&
		remoteCoverUrl &&
		remoteCoverUrl !== sourceCoverUrl
	)
		return remoteCoverUrl

	return Orpheus.getDownloadedCoverUri(sourceKey ?? uniqueKey) ?? remoteCoverUrl
}

export function resolveSourceCover(track: Track) {
	return resolveTrackCover(
		track.uniqueKey,
		track.coverUrl,
		track.playbackRange?.sourceKey,
		track.playbackRange?.sourceCoverUrl,
	)
}
