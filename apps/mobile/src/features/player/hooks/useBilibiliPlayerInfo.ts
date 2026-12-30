import { useShallow } from 'zustand/react/shallow'

import { videoDataQueryKeys } from '@/hooks/queries/bilibili/video'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import { bilibiliApi } from '@/lib/api/bilibili/api'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

/** Shared CID resolution and player metadata for chapters and subtitles. */
export function useBilibiliPlayerInfo(active: boolean) {
	// 非播客模式不需要章节/字幕信息；返回稳定空值，避免普通音乐切歌时
	// 因为订阅当前曲目而反复渲染使用它的播放控件。
	const track = usePlayerStore(
		useShallow((state) => (active ? state.internalTrack : null)),
	)

	const trackId = usePlayerStore((state) =>
		active ? state.orpheusTrack?.id : undefined,
	)

	const metadata =
		track && track.uniqueKey === trackId && track.source === 'bilibili'
			? track.bilibiliMetadata
			: undefined

	const enabled = active && !!metadata

	// Ordinary video playback resolves its first CID in the native stream resolver too.
	const pages = useTracedQuery({
		span: { name: 'bilibili.video.multi_page_list' },
		queryKey: videoDataQueryKeys.getMultiPageList(metadata?.bvid),
		queryFn: ({ signal, span }) =>
			returnOrThrowAsync(
				bilibiliApi
					.withTrace(span)
					.getPageList({ bvid: metadata!.bvid, signal }),
			),
		enabled: enabled && !metadata?.isMultiPage,
		staleTime: 60 * 60 * 1000,
		retry: 1,
		meta: { silent: true },
	})

	const cid = metadata?.isMultiPage
		? (metadata.cid ?? undefined)
		: pages.data?.[0]?.cid

	const info = useTracedQuery({
		span: { name: 'bilibili.video.web_player_info' },
		queryKey: videoDataQueryKeys.getWebPlayerInfo(metadata?.bvid, cid),
		queryFn: ({ signal, span }) =>
			returnOrThrowAsync(
				bilibiliApi.withTrace(span).getWebPlayerInfo({
					bvid: metadata!.bvid,
					cid: cid!,
					signal,
				}),
			),
		enabled: enabled && !!cid,
		staleTime: 5 * 60 * 1000,
		retry: 1,
		meta: { silent: true },
	})

	const waitingForCid =
		enabled && !metadata?.isMultiPage && pages.isPending && !pages.isPaused

	return {
		track,
		trackId,
		metadata,
		cid,
		enabled,
		info,
		isLoading:
			waitingForCid || (enabled && !!cid && info.isPending && !info.isPaused),
		isError:
			enabled &&
			((!metadata?.isMultiPage && (pages.isError || pages.isPaused)) ||
				(!!cid && (info.isError || info.isPaused))),
		retry: async () => {
			if (!metadata?.isMultiPage && (!cid || pages.isError || pages.isPaused))
				await pages.refetch()
			else if (cid) await info.refetch()
		},
	}
}
