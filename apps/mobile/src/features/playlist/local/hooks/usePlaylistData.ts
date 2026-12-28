import { DownloadState, Orpheus } from '@bbplayer/orpheus'
import { useValue } from '@legendapp/state/react'
import { useDeferredValue, useMemo, useEffect } from 'react'

import type { PlaylistSort } from '@/features/playlist/local/sort'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import {
	usePlaylistContents,
	useSearchTracksInPlaylist,
	type usePlaylistContentsInfinite,
} from '@/hooks/queries/db/playlist'
import { useChunkedDownloadStatus } from '@/hooks/queries/orpheus'
import { useIsActuallyOffline } from '@/hooks/utils/useIsActuallyOffline'
import { toastAndLogError } from '@/utils/error-handling'
import { getInternalPlayUri } from '@/utils/player'

const SCOPE = 'UI.Playlist.Local'

type PlaylistContentsData = NonNullable<
	ReturnType<typeof usePlaylistContentsInfinite>['data']
>

const emptyTracks: PlaylistContentsData['pages'][number]['tracks'] = []
const emptyPages: PlaylistContentsData['pages'] = []

export function usePlaylistData(
	id: number,
	playlistData: PlaylistContentsData | undefined,
	isMultiPage: boolean,
	store: PlaylistStore,
	sort: PlaylistSort,
) {
	const { state$ } = store
	const startSearch = useValue(state$.searching)
	const searchQuery = useValue(state$.query)
	const deferredQuery = useDeferredValue(searchQuery)
	const ready = !!playlistData
	const pages = playlistData?.pages ?? emptyPages

	const allLoadedTracks = useMemo(
		() => pages.flatMap((page) => page.tracks),
		[pages],
	)

	const allLoadedSortKeys = useMemo(
		() => pages.flatMap((page) => page.sortKeys),
		[pages],
	)

	// 多 P 续播按原始分 P 顺序计算，独立于展示排序。
	const { data: parts } = usePlaylistContents(id, ready && isMultiPage)
	const allPlaylistTracks = ready && isMultiPage ? parts : undefined

	const isOffline = useIsActuallyOffline()

	const {
		data: searchData,
		isError: isSearchError,
		error: searchError,
	} = useSearchTracksInPlaylist(id, deferredQuery, startSearch, sort)

	// 搜索结果可能包含还没分页加载的曲目。把它们追加在已加载曲目之后，
	// 已加载部分的分块保持不变，缓存不会因为搜索失效
	const downloadStatusKeys = useMemo(() => {
		const keys = allLoadedTracks.map((t) => t.uniqueKey)

		if (!startSearch || !deferredQuery.trim() || !searchData?.length) {
			return keys
		}

		const loaded = new Set(keys)

		for (const track of searchData) {
			if (!loaded.has(track.uniqueKey)) keys.push(track.uniqueKey)
		}

		return keys
	}, [allLoadedTracks, startSearch, deferredQuery, searchData])

	const downloadStatus = useChunkedDownloadStatus(downloadStatusKeys)

	const hasQuery = startSearch && !!deferredQuery.trim()
	useEffect(() => {
		if (hasQuery && isSearchError)
			toastAndLogError('搜索失败', searchError, SCOPE)
	}, [hasQuery, isSearchError, searchError])

	const finalPlaylistData = hasQuery
		? (searchData ?? emptyTracks)
		: allLoadedTracks

	const playableOfflineKeys = useMemo(() => {
		if (!isOffline || !ready) return undefined

		const keys = new Set<string>()
		const urisToCheck: { uniqueKey: string; uri: string }[] = []

		for (const track of finalPlaylistData) {
			if (track.source === 'local') {
				keys.add(track.uniqueKey)
				continue
			}

			const uri = getInternalPlayUri(track)

			if (uri) {
				urisToCheck.push({ uniqueKey: track.uniqueKey, uri })
			}
		}

		const validUris = new Set(
			Orpheus.getLruCachedUris(urisToCheck.map((u) => u.uri)),
		)

		for (const item of urisToCheck) {
			if (
				validUris.has(item.uri) ||
				downloadStatus?.[item.uniqueKey] === DownloadState.COMPLETED
			) {
				keys.add(item.uniqueKey)
			}
		}

		return keys
	}, [ready, isOffline, finalPlaylistData, downloadStatus])

	return {
		startSearch,
		isStale: searchQuery !== deferredQuery,
		allLoadedSortKeys,
		allPlaylistTracks,
		isOffline,
		playableOfflineKeys,
		downloadStatus,
		finalPlaylistData,
	}
}
