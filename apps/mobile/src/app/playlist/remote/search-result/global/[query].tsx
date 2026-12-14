import { useLocalSearchParams, useRouter } from 'expo-router'
import { decode } from 'he'
import { useCallback, useMemo, useRef, useState } from 'react'
import { RefreshControl, StyleSheet, View } from 'react-native'
import { Appbar, Text, useTheme } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import { withSharedTransition } from '@/components/navigation/withSharedTransition'
import { PlaylistError } from '@/features/playlist/remote/components/PlaylistError'
import { TrackList } from '@/features/playlist/remote/components/RemoteTrackList'
import { useTrackSelection } from '@/features/playlist/remote/hooks/useTrackSelection'
import { SearchResultSearchBar } from '@/features/playlist/remote/search-result/components/SearchResultSearchBar'
import { SearchUserHeader } from '@/features/playlist/remote/search-result/components/SearchUserHeader'
import { useSearchInteractions } from '@/features/playlist/remote/search-result/hooks/useSearchInteractions'
import {
	PlaylistTrackListSkeleton,
	TrackListItemSkeletonGroup,
} from '@/features/playlist/skeletons/PlaylistSkeleton'
import { useSearchHistory } from '@/features/search/useSearchHistory'
import { useSearchResults } from '@/hooks/queries/bilibili/search'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useDoubleTapScrollToTop } from '@/hooks/ui/useDoubleTapScrollToTop'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import type { BilibiliSearchVideo } from '@/types/apis/bilibili'
import type { BilibiliTrack, Track } from '@/types/core/media'
import { toastAndLogError } from '@/utils/error-handling'
import {
	matchSearchStrategies,
	navigateWithSearchStrategy,
} from '@/utils/search'
import { formatMMSSToSeconds } from '@/utils/time'

const mapApiItemToTrack = (apiItem: BilibiliSearchVideo): BilibiliTrack => {
	return {
		id: apiItem.aid,
		uniqueKey: `bilibili::${apiItem.bvid}`,
		source: 'bilibili',
		title: apiItem.title.replace(/<em[^>]*>|<\/em>/g, ''),
		artist: {
			id: apiItem.mid,
			name: apiItem.author,
			remoteId: apiItem.mid.toString(),
			source: 'bilibili',
			createdAt: new Date(apiItem.senddate),
			updatedAt: new Date(apiItem.senddate),
		},
		coverUrl: `https:${apiItem.pic}`,
		duration: apiItem.duration ? formatMMSSToSeconds(apiItem.duration) : 0,
		createdAt: new Date(apiItem.senddate),
		updatedAt: new Date(apiItem.senddate),
		titleHtml: apiItem.title,
		bilibiliMetadata: {
			bvid: apiItem.bvid,
			cid: null,
			isMultiPage: false,
			videoIsValid: true,
		},
	}
}

export default withSharedTransition(SearchResultsPage)

function SearchResultsPage() {
	const isListReady = useScreenTransitionReady()
	const { colors } = useTheme()
	const { query } = useLocalSearchParams<{ query: string }>()
	const router = useRouter()

	const { selected, selectMode, toggle, enterSelectMode } = useTrackSelection()

	// 只让最后一次提交生效，避免先提交但解析较慢的关键词覆盖后提交的
	const latestSubmitIdRef = useRef(0)

	// 进入多选会拦截 router.replace，作废还在解析中的提交，避免只写了历史却没跳转
	const handleEnterSelectMode = useCallback(
		(id: number) => {
			latestSubmitIdRef.current++
			enterSelectMode(id)
		},
		[enterSelectMode],
	)

	const selection = useMemo(
		() => ({
			active: selectMode,
			selected,
			toggle,
			enter: handleEnterSelectMode,
		}),
		[selectMode, selected, toggle, handleEnterSelectMode],
	)

	const [refreshing, setRefreshing] = useState(false)
	const openModal = useModalStore((state) => state.open)

	const { listRef, handleDoubleTap } = useDoubleTapScrollToTop()

	const {
		data: searchData,
		isPending: isPendingSearchData,
		isError: isErrorSearchData,
		hasNextPage,
		isFetchingNextPage,
		refetch,
		fetchNextPage,
	} = useSearchResults(query)

	const { addSearchHistory } = useSearchHistory()

	const handleSearchSubmit = useCallback(
		async (nextQuery: string) => {
			const trimmed = nextQuery.trim()

			if (!trimmed) return

			const submitId = ++latestSubmitIdRef.current

			if (trimmed === query) {
				void refetch()

				return
			}

			try {
				const strategy = await matchSearchStrategies(trimmed)

				if (submitId !== latestSubmitIdRef.current) return

				if (
					navigateWithSearchStrategy(strategy, router, { replace: true }) === 1
				) {
					addSearchHistory(trimmed)
				}
			} catch (error) {
				toastAndLogError('搜索失败，请重试', error, 'UI.Search')
			}
		},
		[addSearchHistory, query, refetch, router],
	)

	const { trackMenuItems, playTrack } = useSearchInteractions()

	const uniqueSearchData = useMemo(() => {
		if (!searchData?.pages) {
			return []
		}

		const allTracks = searchData.pages.flatMap((page) => page.result)

		const uniqueMap = new Map(
			allTracks.map((track) => [
				track.bvid,
				{
					...track,
					title: decode(track.title),
				},
			]),
		)

		const uniqueTracks = [...uniqueMap.values()]

		return uniqueTracks.map(mapApiItemToTrack)
	}, [searchData])

	if (!isListReady) {
		return <PlaylistTrackListSkeleton animate={isListReady} />
	}

	if (isErrorSearchData) {
		return <PlaylistError text='加载失败' />
	}

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<Appbar.Header elevated>
				<Appbar.Content
					title={
						selectMode
							? `已选择\u2009${selected.size}\u2009首`
							: `搜索结果\u2009-\u2009${query}`
					}
					onPress={handleDoubleTap}
				/>
				{selectMode ? (
					<>
						<Appbar.Action
							testID='remote-playlist-batch-add'
							icon='playlist-plus'
							onPress={() => {
								const payloads = []

								for (const id of selected) {
									const track = uniqueSearchData.find((t) => t.id === id)

									if (track) {
										payloads.push({
											track: track as Track,
											artist: track.artist!,
										})
									}
								}

								openModal('BatchAddTracksToLocalPlaylist', {
									payloads,
								})
							}}
						/>
					</>
				) : (
					<Appbar.BackAction onPress={() => router.back()} />
				)}
			</Appbar.Header>

			<View style={styles.listContainer}>
				<SearchResultSearchBar
					key={query}
					query={query}
					disabled={selectMode}
					onSubmit={handleSearchSubmit}
				/>
				<TrackList
					transitionSearchCovers
					listRef={listRef}
					style={styles.trackList}
					tracks={uniqueSearchData ?? []}
					playTrack={playTrack}
					trackMenuItems={trackMenuItems}
					selection={selection}
					onEndReached={hasNextPage ? () => fetchNextPage() : undefined}
					hasNextPage={hasNextPage}
					isFetchingNextPage={isFetchingNextPage}
					ListHeaderComponent={<SearchUserHeader query={query} />}
					refreshControl={
						<RefreshControl
							refreshing={refreshing}
							onRefresh={async () => {
								setRefreshing(true)
								await refetch()
								setRefreshing(false)
							}}
							colors={[colors.primary]}
							progressViewOffset={50}
						/>
					}
					ListEmptyComponent={
						isPendingSearchData ? (
							<View>
								<View style={styles.videoLoadingRow}>
									<Text
										variant='titleMedium'
										style={[
											styles.videoSectionTitle,
											{ color: colors.onSurface },
										]}
									>
										相关视频
									</Text>
									<ActivityIndicator
										size='small'
										style={{ marginLeft: 8 }}
									/>
								</View>
								<TrackListItemSkeletonGroup
									count={10}
									animate
								/>
							</View>
						) : (
							<Text
								style={[
									styles.emptyListText,
									{ color: colors.onSurfaceVariant },
								]}
							>
								没有找到与&thinsp;&ldquo;{query}&rdquo;&thinsp;相关的内容
							</Text>
						)
					}
				/>
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	listContainer: {
		flex: 1,
		width: '100%',
		maxWidth: MAX_WIDTH.content,
		alignSelf: 'center',
	},
	trackList: {
		flex: 1,
	},
	emptyListText: {
		paddingVertical: 32,
		textAlign: 'center',
	},
	videoLoadingRow: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingHorizontal: 16,
		marginTop: 18,
		marginBottom: 4,
	},
	videoSectionTitle: {
		fontWeight: 'bold',
	},
})
