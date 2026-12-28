import { useMemo } from 'react'

import {
	playlistKeys,
	usePlaylistContentsInfinite,
	type usePlaylistLists,
	usePlaylistMetadata,
} from '@/hooks/queries/db/playlist'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import { queryClient } from '@/lib/config/queryClient'
import type { Playlist } from '@/types/core/media'

import { usePlaylistSort } from './usePlaylistSort'

export type PlaylistDetail = Playlist & {
	validTrackCount?: number
	totalDuration?: number
}

export function usePlaylistDetail(id: number, fromLibrary: boolean) {
	const transitionReady = useScreenTransitionReady()
	const metadata = usePlaylistMetadata(id)
	const [sort, setSort] = usePlaylistSort(id)
	const contents = usePlaylistContentsInfinite(id, 30, 15, sort)

	// 只借用音乐库已有的信息，统计字段等详情查询返回后再显示。
	const preview = useMemo(() => {
		if (!fromLibrary || !metadata.isPending) return undefined

		return queryClient
			.getQueryData<ReturnType<typeof usePlaylistLists>['data']>(
				playlistKeys.playlistLists(),
			)
			?.find((item) => item.id === id)
	}, [id, fromLibrary, metadata.isPending])

	// 首批曲目与转场并行加载，转场结束前不把缓存的分页交给列表处理。
	const ready = transitionReady && !!metadata.data && !!contents.data

	return {
		sort,
		setSort,
		playlist:
			transitionReady || fromLibrary ? (metadata.data ?? preview) : undefined,
		contents: ready ? contents : undefined,
		transitionReady,
		isError: metadata.isError || contents.isError,
		isMissing: metadata.data === null && !metadata.isError,
	}
}
