import { DownloadState, Orpheus } from '@bbplayer/orpheus'
import { useValue } from '@legendapp/state/react'
import { useDeferredValue, useMemo, useEffect } from 'react'

import {
	DEFAULT_PLAYLIST_SORT,
	isCustomSort,
	sortTracks,
} from '@/features/playlist/local/sort'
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

import { usePlaylistSort } from './usePlaylistSort'

const SCOPE = 'UI.Playlist.Local'

export type PlaylistContentsData = NonNullable<
	ReturnType<typeof usePlaylistContentsInfinite>['data']
>

export function usePlaylistData(
	id: number,
	playlistData: PlaylistContentsData,
	isMultiPage: boolean,
	store: PlaylistStore,
) {
	const { state$ } = store
	const startSearch = useValue(state$.searching)
	const searchQuery = useValue(state$.query)
	const deferredQuery = useDeferredValue(searchQuery)
	const { pages } = playlistData

	const allLoadedTracks = useMemo(
		() => pages.flatMap((page) => page.tracks),
		[pages],
	)

	const allLoadedSortKeys = useMemo(
		() => pages.flatMap((page) => page.sortKeys),
		[pages],
	)

	const [sort, setSort] = usePlaylistSort(id)
	const isSorted = !isCustomSort(sort)

	// 非自定义顺序时需要整个歌单才能正确排序，此时不再走分页。
	// 多 P 视频续播也要按完整的分 P 顺序找下一 P
	const {
		data: allPlaylistTracks,
		isError: isAllPlaylistTracksError,
		error: allPlaylistTracksError,
	} = usePlaylistContents(id, isSorted || isMultiPage)

	/** 完整歌单已就绪，可以展示排序结果 */
	const isSortedReady = isSorted && !!allPlaylistTracks

	/** 完整歌单加载中：先展示（变暗的）分页数据，等待排序结果 */
	const isSortedPending =
		isSorted && !allPlaylistTracks && !isAllPlaylistTracksError

	/**
	 * 页面实际生效的排序：完整歌单加载失败且没有缓存时回退到自定义顺序。
	 * 列表、搜索结果和播放队列都以它为准，保证三者顺序一致。
	 */
	const effectiveSort =
		isSorted && isAllPlaylistTracksError && !allPlaylistTracks
			? DEFAULT_PLAYLIST_SORT
			: sort

	const isSortFallback = isSorted && effectiveSort !== sort

	// 完整歌单加载失败时回退到可继续分页的自定义顺序，避免只能看到部分歌曲。
	// 若仍有上次成功的缓存，则继续按缓存排序展示，只记录错误
	useEffect(() => {
		// 只为续播加载的完整歌单失败时不打扰，没有续播按钮而已
		if (!isAllPlaylistTracksError || !isSorted) return
		toastAndLogError(
			isSortFallback
				? '加载完整歌单失败，暂按自定义顺序显示'
				: '刷新完整歌单失败',
			allPlaylistTracksError,
			SCOPE,
		)
	}, [
		isAllPlaylistTracksError,
		allPlaylistTracksError,
		isSortFallback,
		isSorted,
	])

	const sortedAllTracks = useMemo(
		() => (isSorted ? sortTracks(allPlaylistTracks ?? [], sort) : []),
		[allPlaylistTracks, isSorted, sort],
	)

	const isOffline = useIsActuallyOffline()

	const displayedSourceTracks = isSortedReady
		? sortedAllTracks
		: allLoadedTracks

	const {
		data: searchData,
		isError: isSearchError,
		error: searchError,
	} = useSearchTracksInPlaylist(id, deferredQuery, startSearch)

	const sortedSearchData = useMemo(
		() => sortTracks(searchData ?? [], effectiveSort),
		[searchData, effectiveSort],
	)

	// 搜索结果可能包含还没分页加载的曲目。把它们追加在已加载曲目之后，
	// 已加载部分的分块保持不变，缓存不会因为搜索失效
	const downloadStatusKeys = useMemo(() => {
		const keys = displayedSourceTracks.map((t) => t.uniqueKey)

		if (!startSearch || !deferredQuery.trim() || !searchData?.length) {
			return keys
		}

		const loaded = new Set(keys)

		for (const track of searchData) {
			if (!loaded.has(track.uniqueKey)) keys.push(track.uniqueKey)
		}

		return keys
	}, [displayedSourceTracks, startSearch, deferredQuery, searchData])

	const downloadStatus = useChunkedDownloadStatus(downloadStatusKeys)

	const hasQuery = startSearch && !!deferredQuery.trim()
	useEffect(() => {
		if (hasQuery && isSearchError)
			toastAndLogError('搜索失败', searchError, SCOPE)
	}, [hasQuery, isSearchError, searchError])
	const finalPlaylistData = hasQuery ? sortedSearchData : displayedSourceTracks

	const playableOfflineKeys = useMemo(() => {
		if (!isOffline) return undefined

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
	}, [isOffline, finalPlaylistData, downloadStatus])

	return {
		startSearch,
		isStale: searchQuery !== deferredQuery || isSortedPending,
		sort,
		setSort,
		isSorted,
		isSortedReady,
		isSortedPending,
		effectiveSort,
		allLoadedSortKeys,
		allPlaylistTracks,
		isOffline,
		playableOfflineKeys,
		downloadStatus,
		finalPlaylistData,
	}
}
