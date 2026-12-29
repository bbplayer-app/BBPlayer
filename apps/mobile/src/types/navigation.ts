import type { AlertModalProps } from '@/components/modals/AlertModal'
import type { GarbSkinSearchResult } from '@/lib/api/bilibili/garb'
import type { BatchSyncTarget } from '@/lib/facades/syncBilibiliPlaylist'
import type { MatchResult } from '@/lib/services/externalPlaylistService'
import type { Playlist, Track } from '@/types/core/media'
import type { GenericTrack } from '@/types/external_playlist'
import type { LyricFileData } from '@/types/player/lyrics'
import type { CreateArtistPayload } from '@/types/services/artist'
import type { CreateTrackPayload } from '@/types/services/track'

export interface ModalPropsMap {
	ManualMatchExternalSync: {
		track: GenericTrack
		initialQuery: string
		onMatch: (result: MatchResult) => void
	}
	AddVideoToBilibiliFavorite: { bvid: string }
	EditPlaylistMetadata: { playlist: Playlist }
	EditTrackMetadata: { track: Track }
	CookieLogin: undefined
	CreatePlaylist: {
		redirectToNewPlaylist?: boolean
		onCreated?: (id: number) => void
	}
	UpdateApp: { version: string; notes: string; url: string; forced?: boolean }
	UpdateTrackLocalPlaylists: { track: Track }
	BatchAddTracksToLocalPlaylist:
		| {
				onSelect: (id: number) => void
				localOnly: boolean
		  }
		| {
				payloads: { track: CreateTrackPayload; artist: CreateArtistPayload }[]
		  }
	DuplicateLocalPlaylist: { sourcePlaylistId: number; rawName: string }
	ManualSearchLyrics: { uniqueKey: string; initialQuery: string }
	InputExternalPlaylistInfo: undefined
	Alert: AlertModalProps
	EditLyrics: { uniqueKey: string; lyrics: LyricFileData }
	SleepTimer: undefined
	SaveQueueToPlaylist: { trackIds: string[] }
	DonationQR: { type: 'wechat' | 'alipay' }
	PlaybackSpeed: undefined
	AudioQuality: {
		/** default：设置页改默认音质，列出账号能用的全部档位；track：播放器菜单，只列这首歌有的档位并估算大小 */
		scope: 'default' | 'track'
	}
	EqPresetName: {
		mode: 'create' | 'rename'
		initialName?: string
		onConfirm: (name: string) => void | Promise<void>
	}
	LyricsSelection: undefined
	SongShare: undefined
	SyncLocalToBilibili: { playlistId: number }
	SyncOptions: {
		favoriteId: number
		shouldRedirectToLocalPlaylist?: boolean
	}
	PlaylistSyncProgress: {
		remoteId: number
		type: 'favorite' | 'series'
		shouldRedirectToLocalPlaylist?: boolean
		expandMultiPage?: boolean
	}
	SyncAllFromBilibili: { targets: BatchSyncTarget[] }
	CoverDownloadProgress: undefined
	SkinDownloadProgress: { item: GarbSkinSearchResult }
	EnableSharing: {
		playlistId: number
		shareId?: string | null
		shareRole?: 'owner' | 'editor' | 'subscriber' | null
	}
	SubscribeToSharedPlaylist: undefined
	MergePlaylists: { playlistId?: number }
	StarPrompt: undefined
}

export type ModalKey = keyof ModalPropsMap

export interface ModalInstance<K extends ModalKey = ModalKey> {
	key: K
	props: ModalPropsMap[K]
	options?: { dismissible?: boolean } // default: true
}
