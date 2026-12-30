export interface Artist {
	id: number
	name: string
	avatarUrl?: string | null
	signature?: string | null
	source: 'bilibili' | 'local'
	remoteId?: string | null
	createdAt: Date
	updatedAt: Date
}

export interface PlayRecord {
	startTime: number // 播放开始的时间戳 (ms)
	durationPlayed: number // 实际播放的秒数
	completed: boolean // 是否完整播放
}

/** Absolute bounds in the original medium. All UI playback times are relative. */
export interface PlaybackRange {
	startMs: number
	endMs: number
	sourceDuration: number // seconds
	sourceKey: string
	segmentId?: string // only independent tracks have a new identity
	sourceCoverUrl?: string | null // original artwork when the segment was created
}

interface BaseTrack {
	playbackRange?: PlaybackRange | null
	id: number
	uniqueKey: string
	title: string
	artist: Artist | null
	coverUrl: string | null
	source: 'bilibili' | 'local'
	createdAt: Date
	duration: number // 歌曲时长，单位：秒
	updatedAt: Date
}

export interface BilibiliTrack extends BaseTrack {
	source: 'bilibili'
	titleHtml?: string // 带有高亮标签的标题
	bilibiliMetadata: {
		bvid: string
		cid: number | null
		isMultiPage: boolean
		videoIsValid: boolean
		mainTrackTitle?: string | null // 如果是分 p 视频，保存该分 p 所在的主视频标题
		// 运行时产生的数据，在获取流后才会存在
		bilibiliStreamUrl?: {
			url: string
			quality: number
			getTime: number
			type: 'mp4' | 'dash' | 'local'
			volume?: {
				measured_i: number
				target_i: number
				multi_scene_args: {
					high_dynamic_target_i: '-24'
					normal_target_i: '-14'
					undersized_target_i: '-28'
				}
			}
		}
	}
}

export interface LocalTrack extends BaseTrack {
	source: 'local'
	localMetadata: {
		localPath: string
	}
}

export type Track = BilibiliTrack | LocalTrack

export type PlaylistPlayerPreference = 'inherit' | 'music' | 'podcast'

export interface Playlist {
	playerPreference: PlaylistPlayerPreference
	id: number
	title: string
	author: Artist | null // 本地播放列表不存在 author
	description: string | null
	coverUrl: string | null
	itemCount: number
	contents?: Track[]
	type:
		| 'favorite'
		| 'collection'
		| 'series'
		| 'multi_page'
		| 'local'
		| 'dynamic'
	remoteSyncId: number | null
	lastSyncedAt: Date | null
	// 歌单分享功能字段
	shareId: string | null
	shareRole: 'owner' | 'editor' | 'subscriber' | null
	lastShareSyncAt: Date | null
	isPinned?: boolean
	createdAt: Date
	updatedAt: Date
}
