import { Orpheus, RepeatMode } from '@bbplayer/orpheus'
import { uuid } from 'expo'

import { setPlayerRepeatMode } from '@/hooks/player/usePlaybackOptions'
import { playlistKeys } from '@/hooks/queries/db/playlist'
import { trackKeys } from '@/hooks/queries/db/track'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { queryClient } from '@/lib/config/queryClient'
import db from '@/lib/db/db'
import { artistService } from '@/lib/services/artistService'
import { playlistService } from '@/lib/services/playlistService'
import { trackService } from '@/lib/services/trackService'
import type { PlaybackRange, Track } from '@/types/core/media'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'
import { addToQueue, applyPlaybackRangeToCurrentTrack } from '@/utils/player'

import type { SegmentRange, SegmentDraft } from './timeline'

function makeRange(
	track: Track,
	range: SegmentRange,
	segmentId?: string,
): PlaybackRange {
	const sourceDuration = track.playbackRange?.sourceDuration ?? track.duration
	const { startMs, endMs } = range

	if (
		!Number.isSafeInteger(startMs) ||
		!Number.isSafeInteger(endMs) ||
		startMs < 0 ||
		startMs >= endMs ||
		!(endMs <= Math.round(sourceDuration * 1000))
	) {
		throw new Error('播放区间超出原曲范围')
	}

	return {
		startMs,
		endMs,
		sourceDuration,
		sourceKey: track.playbackRange?.sourceKey ?? track.uniqueKey,
		segmentId,
		sourceCoverUrl: track.playbackRange?.segmentId
			? track.playbackRange.sourceCoverUrl
			: segmentId
				? track.coverUrl
				: undefined,
	}
}

function invalidateTracks() {
	void queryClient.invalidateQueries({ queryKey: playlistKeys.all })
	void queryClient.invalidateQueries({ queryKey: trackKeys.all })
}

export async function saveRange(
	track: Track,
	range: SegmentRange | null,
	loop: boolean,
) {
	const segmentId = track.playbackRange?.segmentId
	const sourceDuration = track.playbackRange?.sourceDuration ?? track.duration

	// Resetting an independent clip must keep its own key even at full length.
	const playbackRange =
		range || segmentId
			? makeRange(
					track,
					range ?? { startMs: 0, endMs: Math.round(sourceDuration * 1000) },
					segmentId,
				)
			: null

	const updated = await returnOrThrowAsync(
		trackService.updateTrack({
			id: track.id,
			source: track.source,
			duration: playbackRange
				? (playbackRange.endMs - playbackRange.startMs) / 1000
				: sourceDuration,
			playbackRange,
		}),
	)

	invalidateTracks()

	if (
		usePlayerStore.getState().internalTrack?.uniqueKey === updated.uniqueKey
	) {
		usePlayerStore.setState({ internalTrack: updated })
	}

	const current = await applyPlaybackRangeToCurrentTrack(updated, loop)

	if (loop && !current) {
		const index = (await Orpheus.getQueue()).findIndex(
			(item) => item.id === updated.uniqueKey,
		)

		if (index >= 0) {
			await Orpheus.skipTo(index)
			await Orpheus.play()
		} else {
			const added = await addToQueue({
				tracks: [updated],
				playNow: true,
				clearQueue: false,
				playNext: false,
				startFromKey: updated.uniqueKey,
			})

			if (!added) throw new Error('区间已保存，启动循环失败')
		}

		await setPlayerRepeatMode(RepeatMode.TRACK)
	}

	return updated
}

export async function createSegments(
	track: Track,
	segments: SegmentDraft[],
	playlistId: number,
) {
	if (!segments.length) throw new Error('请至少选择一个片段')

	const drafts = segments.map((segment) => {
		const title = segment.title.trim()

		if (!title) throw new Error('请填写曲目名称')

		return {
			title,
			artistName: segment.artistName.trim(),
			coverUrl: segment.coverUrl?.trim() || null,
			duration: (segment.endMs - segment.startMs) / 1000,
			playbackRange: makeRange(track, segment, uuid.v4()),
		}
	})

	const title = await db.transaction(async (tx) => {
		const playlist = await tx.query.playlists.findFirst({
			where: { id: playlistId, type: 'local' },
			columns: { title: true, shareId: true },
		})

		if (!playlist || playlist.shareId) {
			throw new Error('虚拟曲目只能保存到未共享的本地歌单')
		}

		const originalArtist = track.artist

		const artistIds = await artistService
			.withDB(tx)
			.localArtistIds(
				drafts.flatMap(({ artistName }) =>
					artistName && artistName !== originalArtist?.name ? [artistName] : [],
				),
			)

		if (originalArtist) artistIds.set(originalArtist.name, originalArtist.id)

		const payloads = drafts.map(({ artistName, ...draft }) => ({
			...track,
			...draft,
			artistId: artistIds.get(artistName),
		}))

		const ids = await returnOrThrowAsync(
			trackService.withDB(tx).findOrCreateManyTracks(payloads, track.source),
		)
		// Local playlists prepend new rows in descending sort-key order.

		const trackIds = [...ids.values()].toReversed()
		await returnOrThrowAsync(
			playlistService
				.withDB(tx)
				.addManyTracksToLocalPlaylist(playlistId, trackIds),
		)

		return playlist.title
	})

	invalidateTracks()

	return title
}
