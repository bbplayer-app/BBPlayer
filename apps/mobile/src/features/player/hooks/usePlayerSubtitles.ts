import { useMemo, useState } from 'react'

import { useBilibiliPlayerInfo } from '@/features/player/hooks/useBilibiliPlayerInfo'
import { clipTimedLines } from '@/features/player/utils/lyricTimeline'
import {
	selectSubtitle,
	subtitleLines,
} from '@/features/player/utils/subtitles'
import useAppStore from '@/hooks/stores/useAppStore'
import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import { bilibiliApi } from '@/lib/api/bilibili/api'
import type { BilibiliSubtitleTrack } from '@/types/apis/bilibili'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

export function usePlayerSubtitles(active: boolean) {
	const player = useBilibiliPlayerInfo(active)

	const preferredLanguage = useAppStore(
		(state) => state.settings.podcastSubtitleLanguage,
	)

	const [selection, setSelection] = useState<{ key: string; id: string }>()
	const range = player.track?.playbackRange
	const key = `${player.metadata?.bvid}:${player.cid}:${player.trackId}:${range?.startMs}:${range?.endMs}`

	const tracks = (
		player.metadata ? (player.info.data?.subtitle?.subtitles ?? []) : []
	).filter((track) => !!track.subtitle_url)

	const selected =
		(selection?.key === key
			? tracks.find(
					(track) => (track.id_str ?? String(track.id)) === selection.id,
				)
			: undefined) ?? selectSubtitle(tracks, preferredLanguage)

	const url = selected?.subtitle_url

	const content = useTracedQuery({
		span: { name: 'bilibili.video.subtitle' },
		queryKey: ['bilibili', 'subtitles', player.metadata?.bvid, player.cid, url],
		queryFn: ({ signal, span }) =>
			returnOrThrowAsync(
				bilibiliApi.withTrace(span).getSubtitle({ url: url ?? '', signal }),
			),
		enabled: active && player.enabled && !!url,
		staleTime: 5 * 60 * 1000,
		retry: 1,
		meta: { silent: true },
	})

	const lines = useMemo(() => {
		const cues = subtitleLines(content.data)

		return range ? clipTimedLines(cues, range.startMs, range.endMs) : cues
	}, [content.data, range])

	return {
		key,
		tracks,
		selected,
		lines,
		trackId: player.trackId,
		title: player.track?.title ?? 'B 站字幕',
		isLocal: player.track?.source === 'local',
		isLoading:
			player.isLoading || (!!url && content.isPending && !content.isPaused),
		isError: player.isError || (!!url && (content.isError || content.isPaused)),
		select: (track: BilibiliSubtitleTrack) => {
			setSelection({ key, id: track.id_str ?? String(track.id) })
			useAppStore.getState().setSettings({ podcastSubtitleLanguage: track.lan })
		},
		retry: async () => {
			// Refresh signed URLs as well as the subtitle body when retrying.
			await player.retry()

			if (url) await content.refetch()
		},
	}
}
