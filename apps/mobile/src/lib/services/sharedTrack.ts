import type { TrackInput } from '@bbplayer/backend'

import type { PlaybackRange } from '@/types/core/media'

export type SharedTrackSource = {
	uniqueKey: string
	title: string
	artistName: string | null
	artistId: string | null
	coverUrl: string | null
	duration: number | null
	playbackRange: PlaybackRange | null
	bvid: string | null
	cid: number | null
}

export function isVirtualKey(key: string) {
	return key.startsWith('segment::')
}

// 首次分享和增量同步共用同一份白名单，AB 只在本机生效。
export function toSharedTrack(track: SharedTrackSource): TrackInput | null {
	if (
		!track.bvid ||
		isVirtualKey(track.uniqueKey) ||
		track.playbackRange?.segmentId
	)
		return null

	return {
		unique_key: track.uniqueKey,
		title: track.title,
		artist_name: track.artistName ?? undefined,
		artist_id: track.artistId ?? undefined,
		cover_url: track.coverUrl ?? undefined,
		duration:
			track.playbackRange?.sourceDuration ?? track.duration ?? undefined,
		bilibili_bvid: track.bvid,
		bilibili_cid: track.cid?.toString(),
	}
}
