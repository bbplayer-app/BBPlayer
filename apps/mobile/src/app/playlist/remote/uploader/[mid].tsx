import { useImage } from 'expo-image'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { RefreshControl, StyleSheet, View } from 'react-native'
import { Appbar, Text, useTheme } from 'react-native-paper'
import { Searchbar as SearchBar } from 'react-native-paper'
import Animated, {
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'

import Button from '@/components/common/Button'
import PlaylistDetailLayout from '@/components/layout/PlaylistDetailLayout'
import { PlaylistError } from '@/features/playlist/remote/components/PlaylistError'
import { PlaylistHeader } from '@/features/playlist/remote/components/PlaylistHeader'
import { TrackList } from '@/features/playlist/remote/components/RemoteTrackList'
import {
	mapSpaceCollectionItems,
	UploaderCollectionsSection,
} from '@/features/playlist/remote/components/UploaderCollectionsSection'
import { UploaderSortControls } from '@/features/playlist/remote/components/UploaderSortControls'
import { usePlaylistMenu } from '@/features/playlist/remote/hooks/usePlaylistMenu'
import { useRemotePlaylist } from '@/features/playlist/remote/hooks/useRemotePlaylist'
import { useTrackSelection } from '@/features/playlist/remote/hooks/useTrackSelection'
import { PlaylistPageSkeleton } from '@/features/playlist/skeletons/PlaylistSkeleton'
import { useSetUserFollowing } from '@/hooks/mutations/bilibili/relations'
import { useUserRelation } from '@/hooks/queries/bilibili/relations'
import {
	useInfiniteGetUserUploadedVideos,
	useGetTopUserUploadedVideos,
	useInfiniteUserSpaceCollections,
	useOtherUserInfo,
	usePersonalInformation,
} from '@/hooks/queries/bilibili/user'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import useAppStore from '@/hooks/stores/useAppStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useDoubleTapScrollToTop } from '@/hooks/ui/useDoubleTapScrollToTop'
import { usePlaylistBackgroundColor } from '@/hooks/ui/usePlaylistBackgroundColor'
import { useDebouncedValue } from '@/hooks/utils/useDebouncedValue'
import { bv2av } from '@/lib/api/bilibili/utils'
import {
	getPlaybackPauseIntentRevision,
	getPlaybackQueueRevision,
} from '@/lib/player/playbackSession'
import type {
	BilibiliUserInfo,
	BilibiliUserUploadedVideosOrder,
	BilibiliUserUploadedVideosResponse,
} from '@/types/apis/bilibili'
import type { BilibiliTrack, Track } from '@/types/core/media'
import { resolveBilibiliImageUrl } from '@/utils/imageUrl'
import { formatMMSSToSeconds } from '@/utils/time'
import toast from '@/utils/toast'

const SEARCHBAR_HEIGHT = 72

const mapApiItemToTrack = (
	apiItem: BilibiliUserUploadedVideosResponse['list']['vlist'][0],
	uploaderData: BilibiliUserInfo,
): BilibiliTrack => {
	return {
		id: bv2av(apiItem.bvid),
		uniqueKey: `bilibili::${apiItem.bvid}`,
		source: 'bilibili',
		title: apiItem.title,
		artist: {
			id: uploaderData.mid,
			name: uploaderData.name,
			avatarUrl: uploaderData.face,
			source: 'bilibili',
			remoteId: uploaderData.mid.toString(),
			createdAt: new Date(apiItem.created),
			updatedAt: new Date(apiItem.created),
		},
		coverUrl: apiItem.pic,
		duration: formatMMSSToSeconds(apiItem.length),
		bilibiliMetadata: {
			bvid: apiItem.bvid,
			cid: null,
			isMultiPage: false,
			videoIsValid: true,
		},
		createdAt: new Date(apiItem.created),
		updatedAt: new Date(apiItem.created),
	}
}

export default function UploaderPage() {
	const isListReady = useScreenTransitionReady()
	const { mid } = useLocalSearchParams<{ mid: string }>()
	const theme = useTheme()
	const { colors } = theme
	const router = useRouter()
	const [refreshing, setRefreshing] = useState(false)
	const enable = useAppStore((state) => state.hasBilibiliCookie())
	const accountMid = useAppStore((state) => state.bilibiliCookie?.DedeUserID)
	const { data: personalInfo } = usePersonalInformation()
	const isSelf = Number(accountMid ?? personalInfo?.mid) === Number(mid)
	const relation = useUserRelation(Number(mid))
	const setFollowing = useSetUserFollowing(Number(mid))
	const followingBusy = useRef(false)

	const isFollowing =
		relation.data?.attribute === 2 || relation.data?.attribute === 6

	const isBlocked = relation.data?.attribute === 128

	const handleFollowing = async () => {
		if (followingBusy.current) return

		if (relation.isError) {
			void relation.refetch()

			return
		}

		if (!relation.data || isSelf || isBlocked) return
		followingBusy.current = true

		try {
			await setFollowing.mutateAsync(!isFollowing)
		} catch {
			// The mutation reports the error without changing the displayed relationship.
		}

		followingBusy.current = false
	}

	const { selected, selectMode, toggle, enterSelectMode, exitSelectMode } =
		useTrackSelection()

	const selection = useMemo(
		() => ({
			active: selectMode,
			selected,
			toggle,
			enter: enterSelectMode,
		}),
		[selectMode, selected, toggle, enterSelectMode],
	)

	const [searchQuery, setSearchQuery] = useState('')
	const [startSearch, setStartSearch] = useState(false)

	const [sortOrder, setSortOrder] =
		useState<BilibiliUserUploadedVideosOrder>('pubdate')

	const [isPlayingTopTracks, setIsPlayingTopTracks] = useState(false)
	const playingTopTracksRef = useRef(false)

	const searchbarHeight = useSharedValue(0)
	const debouncedQuery = useDebouncedValue(searchQuery, 200)
	const openModal = useModalStore((state) => state.open)

	const { listRef, handleDoubleTap } = useDoubleTapScrollToTop()

	const searchbarAnimatedStyle = useAnimatedStyle(() => ({
		height: searchbarHeight.value,
	}))

	useEffect(() => {
		searchbarHeight.set(
			withTiming(startSearch ? SEARCHBAR_HEIGHT : 0, { duration: 180 }),
		)
	}, [searchbarHeight, startSearch])

	const {
		data: uploadedVideos,
		isPending: isUploadedVideosPending,
		isPlaceholderData: isUploadedVideosTransitioning,
		isError: isUploadedVideosError,
		fetchNextPage,
		refetch,
		hasNextPage,
	} = useInfiniteGetUserUploadedVideos(Number(mid), debouncedQuery, sortOrder)

	const {
		isFetching: isTopUploadedVideosFetching,
		refetch: refetchTopUploadedVideos,
	} = useGetTopUserUploadedVideos(Number(mid), sortOrder)

	const {
		data: spaceCollections,
		isPending: isSpaceCollectionsPending,
		isFetchingNextPage: isSpaceCollectionsFetchingNext,
		hasNextPage: hasNextSpaceCollections,
		fetchNextPage: fetchNextSpaceCollections,
		refetch: refetchSpaceCollections,
	} = useInfiniteUserSpaceCollections(Number(mid))

	const {
		data: uploaderUserInfo,
		isPending: isUserInfoPending,
		isError: isUserInfoError,
		refetch: refetchUploaderUserInfo,
	} = useOtherUserInfo(Number(mid))

	const tracks = useMemo(() => {
		if (!uploadedVideos || !uploaderUserInfo) return []

		return uploadedVideos.pages
			.flatMap((page) => page.list.vlist)
			.map((item) => mapApiItemToTrack(item, uploaderUserInfo))
	}, [uploadedVideos, uploaderUserInfo])

	const coverRef = useImage(
		resolveBilibiliImageUrl(uploaderUserInfo?.face) ?? '',
		{
			onError: () => void 0,
		},
	)

	const {
		backgroundColor,
		primaryButtonColor,
		primaryButtonTextColor,
		secondaryButtonContainerColor,
		secondaryButtonIconColor,
	} = usePlaylistBackgroundColor(coverRef, theme.dark, colors.background)

	const { playTrack, playTracks } = useRemotePlaylist()
	const isTopTracksBusy = isTopUploadedVideosFetching || isPlayingTopTracks

	const collectionItems = useMemo(
		() =>
			mapSpaceCollectionItems(
				spaceCollections?.pages.flatMap((page) => [
					...page.items_lists.seasons_list,
					...page.items_lists.series_list,
				]) ?? [],
			),
		[spaceCollections],
	)

	const handlePlayTopTracks = async () => {
		if (
			playingTopTracksRef.current ||
			isTopUploadedVideosFetching ||
			!uploaderUserInfo
		) {
			return
		}

		playingTopTracksRef.current = true
		setIsPlayingTopTracks(true)
		const expectedQueueRevision = getPlaybackQueueRevision()
		const expectedPauseIntentRevision = getPlaybackPauseIntentRevision()

		try {
			const result = await refetchTopUploadedVideos()

			if (result.isError || !result.data) {
				toast.error('获取热门作品失败')

				return
			}

			const topTracks = result.data.list.vlist.map((item) =>
				mapApiItemToTrack(item, uploaderUserInfo),
			)

			if (topTracks.length === 0) {
				toast.info('这个 UP 主没有可播放的作品')

				return
			}

			await playTracks(
				topTracks,
				true,
				expectedQueueRevision,
				expectedPauseIntentRevision,
			)
		} finally {
			playingTopTracksRef.current = false
			setIsPlayingTopTracks(false)
		}
	}

	const handleSortOrderChange = (
		nextOrder: BilibiliUserUploadedVideosOrder,
	) => {
		if (nextOrder === sortOrder) return

		if (selectMode) exitSelectMode()

		setSortOrder(nextOrder)
	}

	const playButtonText =
		sortOrder === 'pubdate'
			? '播放最新 50 首'
			: sortOrder === 'click'
				? '播放热门 50 首'
				: '播放收藏最多 50 首'

	const trackMenuItems = usePlaylistMenu(playTrack)

	useEffect(() => {
		if (typeof mid !== 'string') {
			router.replace('/+not-found')
		}
	}, [mid, router])

	usePreventRemove(startSearch || selectMode, () => {
		if (startSearch) setStartSearch(false)

		if (selectMode) exitSelectMode()
	})

	if (typeof mid !== 'string') {
		return null
	}

	if (!enable) {
		return (
			<View
				style={[styles.loginContainer, { backgroundColor: colors.background }]}
			>
				<Text
					variant='titleMedium'
					style={styles.loginText}
				>
					登录{'\u2009bilibili\u2009'}账号后才能查看{'\u2009up\u2009'}主作品
					{'\n\n'}
					为什么：bilibili
					对访问用户个人空间和上传的视频接口有莫名其妙的风控校验
				</Text>
				<Button
					testID='uploader-login'
					mode='contained'
					onPress={() => {
						router.navigate('/settings/bilibili-account/qrcode-login')
					}}
				>
					登录
				</Button>
			</View>
		)
	}

	if (isUserInfoPending || !isListReady) {
		return <PlaylistPageSkeleton animate={isListReady} />
	}

	if (!uploadedVideos && isUploadedVideosPending && !startSearch) {
		return <PlaylistPageSkeleton animate={isListReady} />
	}

	if (isUserInfoError || !uploaderUserInfo) {
		return (
			<PlaylistError
				text='加载 UP 主信息失败'
				onRetry={() => void refetchUploaderUserInfo()}
			/>
		)
	}

	return (
		<View style={[styles.container, { backgroundColor }]}>
			<Appbar.Header
				elevated
				style={{ backgroundColor: 'transparent' }}
			>
				<Appbar.Content
					title={
						selectMode
							? `已选择\u2009${selected.size}\u2009首`
							: uploaderUserInfo.name
					}
					onPress={handleDoubleTap}
				/>
				<Appbar.BackAction onPress={() => router.back()} />
				{selectMode ? (
					<>
						<Appbar.Action
							testID='remote-playlist-batch-add'
							icon='playlist-plus'
							onPress={() => {
								const payloads = []

								for (const id of selected) {
									const track = tracks.find((t) => t.id === id)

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
					<Appbar.Action
						testID='remote-playlist-search'
						icon={startSearch ? 'close' : 'magnify'}
						onPress={() => setStartSearch((prev) => !prev)}
					/>
				)}
			</Appbar.Header>

			{/* 搜索框 */}
			<Animated.View
				style={[styles.searchbarContainer, searchbarAnimatedStyle]}
			>
				<SearchBar
					mode='view'
					placeholder='搜索歌曲'
					onChangeText={setSearchQuery}
					value={searchQuery}
				/>
			</Animated.View>

			<PlaylistDetailLayout
				header={
					<View>
						<PlaylistHeader
							cover={coverRef ?? undefined}
							title={uploaderUserInfo.name}
							subtitles={
								uploadedVideos
									? `${uploadedVideos.pages[0].page.count}\u2009首歌曲`
									: undefined
							}
							description={uploaderUserInfo.sign}
							onClickMainButton={isSelf ? undefined : handleFollowing}
							mainButtonIcon={isFollowing ? 'account-check' : 'account-plus'}
							mainButtonText={
								setFollowing.isPending
									? '处理中'
									: relation.isError
										? '关注状态加载失败，重试'
										: isBlocked
											? '已拉黑'
											: relation.isPending
												? '加载关注状态'
												: isFollowing
													? '取消关注'
													: '关注 UP 主'
							}
							mainButtonLoading={setFollowing.isPending || relation.isFetching}
							disableMainButton={
								setFollowing.isPending || relation.isFetching || isBlocked
							}
							secondaryButtonText={playButtonText}
							secondaryButtonIcon='play-circle'
							onClickSecondaryButton={() => void handlePlayTopTracks()}
							disableSecondaryButton={isTopTracksBusy}
							id={Number(mid)}
							primaryButtonColor={primaryButtonColor}
							primaryButtonTextColor={primaryButtonTextColor}
							secondaryButtonContainerColor={secondaryButtonContainerColor}
							secondaryButtonIconColor={secondaryButtonIconColor}
						/>
						<UploaderCollectionsSection
							items={collectionItems}
							total={spaceCollections?.pages[0]?.items_lists.page.total}
							isLoading={isSpaceCollectionsPending}
							hasNextPage={hasNextSpaceCollections}
							isLoadingMore={isSpaceCollectionsFetchingNext}
							onLoadMore={() => void fetchNextSpaceCollections()}
						/>
						<UploaderSortControls
							value={sortOrder}
							onChange={handleSortOrderChange}
							isFetching={isUploadedVideosTransitioning || isTopTracksBusy}
						/>
					</View>
				}
			>
				{(listHeader) => (
					<TrackList
						listRef={listRef}
						tracks={tracks ?? []}
						playTrack={playTrack}
						trackMenuItems={trackMenuItems}
						selection={selection}
						isTransitioning={isUploadedVideosTransitioning}
						ListHeaderComponent={listHeader}
						refreshControl={
							<RefreshControl
								refreshing={refreshing}
								onRefresh={async () => {
									setRefreshing(true)
									await Promise.all([
										refetch(),
										relation.refetch(),
										refetchSpaceCollections(),
									])
									setRefreshing(false)
								}}
								colors={[colors.primary]}
								progressViewOffset={50}
							/>
						}
						onEndReached={hasNextPage ? () => fetchNextPage() : undefined}
						hasNextPage={hasNextPage}
						{...(isUploadedVideosError && tracks.length === 0
							? {
									ListEmptyComponent: (
										<PlaylistError
											text='加载投稿失败'
											onRetry={() => void refetch()}
											style={styles.inlineError}
										/>
									),
								}
							: {})}
					/>
				)}
			</PlaylistDetailLayout>
		</View>
	)
}

const styles = StyleSheet.create({
	loginContainer: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		gap: 16,
		paddingHorizontal: 25,
	},
	loginText: {
		textAlign: 'center',
	},
	container: {
		flex: 1,
	},
	searchbarContainer: {
		overflow: 'hidden',
	},
	inlineError: {
		minHeight: 260,
		backgroundColor: 'transparent',
	},
})
