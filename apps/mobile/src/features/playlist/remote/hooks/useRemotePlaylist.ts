import { useCallback } from 'react'

import { syncFacade } from '@/lib/facades/syncBilibiliPlaylist'
import {
	getPlaybackPauseIntentRevision,
	getPlaybackQueueRevision,
} from '@/lib/player/playbackSession'
import type { BilibiliTrack } from '@/types/core/media'
import { toastAndLogError } from '@/utils/error-handling'
import { reportErrorToSentry } from '@/utils/log'
import { addToQueue } from '@/utils/player'
import toast from '@/utils/toast'

export function useRemotePlaylist() {
	const playTracks = useCallback(
		async (
			tracks: BilibiliTrack[],
			clearQueue = false,
			expectedQueueRevision?: number,
			expectedPauseIntentRevision?: number,
		) => {
			if (tracks.length === 0) return false

			const isRequestStale = () => {
				if (
					expectedQueueRevision !== undefined &&
					getPlaybackQueueRevision() !== expectedQueueRevision
				) {
					toast.info('播放队列已发生变化，本次播放已取消')

					return true
				}

				if (
					expectedPauseIntentRevision !== undefined &&
					getPlaybackPauseIntentRevision() !== expectedPauseIntentRevision
				) {
					toast.info('播放已暂停，本次批量播放已取消')

					return true
				}

				return false
			}

			for (const track of tracks) {
				if (isRequestStale()) return false

				// 曲目录入是幂等的本地元数据缓存，可能已被歌单或历史引用，
				// 因此批量请求取消时保留已录入记录，只尽早停止后续写入。
				const createIt = await syncFacade.addTrackToLocal(track)

				if (createIt.isErr()) {
					toastAndLogError(
						'将 track 录入本地失败',
						createIt.error,
						'UI.Playlist.Remote',
					)
					reportErrorToSentry(
						createIt.error,
						'将 track 录入本地失败',
						'UI.Playlist.Remote',
					)

					return false
				}
			}

			if (isRequestStale()) return false

			return addToQueue({
				tracks,
				playNow: true,
				clearQueue,
				playNext: false,
				startFromKey: tracks[0].uniqueKey,
				expectedQueueRevision,
				expectedPauseIntentRevision,
			})
		},
		[],
	)

	const playTrack = useCallback(
		async (track: BilibiliTrack, playNext = false) => {
			const createIt = await syncFacade.addTrackToLocal(track)

			if (createIt.isErr()) {
				toastAndLogError(
					'将 track 录入本地失败',
					createIt.error,
					'UI.Playlist.Remote',
				)
				reportErrorToSentry(
					createIt.error,
					'将 track 录入本地失败',
					'UI.Playlist.Remote',
				)

				return
			}

			void addToQueue({
				tracks: [track],
				playNow: !playNext,
				clearQueue: false,
				playNext: playNext,
				startFromKey: track.uniqueKey,
			})
		},
		[],
	)

	return { playTrack, playTracks }
}
