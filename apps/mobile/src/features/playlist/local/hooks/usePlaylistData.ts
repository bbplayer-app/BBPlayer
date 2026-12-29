import { useValue } from '@legendapp/state/react'
import { useDeferredValue, useMemo, useEffect } from 'react'

import type { PlaylistSort } from '@/features/playlist/local/sort'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import {
	useSearchTracksInPlaylist,
	type usePlaylistContentsInfinite,
} from '@/hooks/queries/db/playlist'
import { useChunkedDownloadStatus } from '@/hooks/queries/orpheus'
import { useIsActuallyOffline } from '@/hooks/utils/useIsActuallyOffline'
import { playableOfflineKeysFor } from '@/lib/player/downloads'
import { downloadKey } from '@/utils/downloadKey'
import { toastAndLogError } from '@/utils/error-handling'

const SCOPE = 'UI.Playlist.Local'

type PlaylistContentsData = NonNullable<
	ReturnType<typeof usePlaylistContentsInfinite>['data']
>

const emptyTracks: PlaylistContentsData['pages'][number]['tracks'] = []
const emptyPages: PlaylistContentsData['pages'] = []

export function usePlaylistData(
	id: number,
	playlistData: PlaylistContentsData | undefined,
	store: PlaylistStore,
	sort: PlaylistSort,
) {
	const { state$ } = store
	const startSearch = useValue(state$.searching)
	const searchQuery = useValue(state$.query)
	const deferredQuery = useDeferredValue(searchQuery)
	const pages = playlistData?.pages ?? emptyPages

	const allLoadedTracks = useMemo(
		() => pages.flatMap((page) => page.tracks),
		[pages],
	)

	const allLoadedSortKeys = useMemo(
		() => pages.flatMap((page) => page.sortKeys),
		[pages],
	)

	const isOffline = useIsActuallyOffline()

	const {
		data: searchData,
		isError: isSearchError,
		error: searchError,
	} = useSearchTracksInPlaylist(id, deferredQuery, startSearch, sort)

	// 搜索结果可能包含还没分页加载的曲目。把它们追加在已加载曲目之后，
	// 已加载部分的分块保持不变，缓存不会因为搜索失效
	const downloadStatusKeys = useMemo(() => {
		const keys = new Set(allLoadedTracks.map(downloadKey))

		if (startSearch && deferredQuery.trim() && searchData) {
			for (const track of searchData) keys.add(downloadKey(track))
		}

		return [...keys]
	}, [allLoadedTracks, startSearch, deferredQuery, searchData])

	const hasQuery = startSearch && !!deferredQuery.trim()
	useEffect(() => {
		if (hasQuery && isSearchError)
			toastAndLogError('搜索失败', searchError, SCOPE)
	}, [hasQuery, isSearchError, searchError])

	const finalPlaylistData = hasQuery
		? (searchData ?? emptyTracks)
		: allLoadedTracks

	return {
		startSearch,
		isStale: searchQuery !== deferredQuery,
		allLoadedSortKeys,
		isOffline,
		downloadStatusKeys,
		finalPlaylistData,
	}
}

export function usePlaylistDownloadStatus(
	downloadStatusKeys: string[],
	finalPlaylistData: PlaylistContentsData['pages'][number]['tracks'],
	isOffline: boolean,
) {
	const downloadStatus = useChunkedDownloadStatus(downloadStatusKeys)

	const playableOfflineKeys = useMemo(() => {
		if (!isOffline) return undefined

		return playableOfflineKeysFor(finalPlaylistData, downloadStatus)
	}, [isOffline, finalPlaylistData, downloadStatus])

	return { downloadStatus, playableOfflineKeys }
}
