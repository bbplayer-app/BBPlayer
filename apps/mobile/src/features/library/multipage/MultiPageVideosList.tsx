import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useState } from 'react'
import { RefreshControl, StyleSheet, View } from 'react-native'
import { Button, Text, useTheme } from 'react-native-paper'

import { DataFetchingError } from '@/features/library/shared/DataFetchingError'
import TabDisable from '@/features/library/shared/TabDisabled'
import { useLibraryGrid } from '@/features/library/shared/useLibraryGrid'
import { usePlaylistReturnTarget } from '@/features/library/shared/usePlaylistReturnTarget'
import { MultiPageVideosListSkeleton } from '@/features/library/skeletons/LibraryTabSkeleton'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import {
	useGetFavoritePlaylists,
	useInfiniteFavoriteList,
} from '@/hooks/queries/bilibili/favorite'
import { usePersonalInformation } from '@/hooks/queries/bilibili/user'
import useAppStore from '@/hooks/stores/useAppStore'
import type { BilibiliFavoriteListContent } from '@/types/apis/bilibili'

import MultiPageVideosItem from './MultiPageVideosItem'

const MultiPageVideosListComponent = memo(() => {
	const { colors } = useTheme()
	const { columns } = useLibraryGrid()
	const haveTrack = useHasCurrentTrack()
	const { listRef, rememberPlaylist } = usePlaylistReturnTarget(haveTrack)

	const renderPlaylistItem = useCallback(
		({ item }: { item: BilibiliFavoriteListContent }) => (
			<MultiPageVideosItem
				item={item}
				onOpen={rememberPlaylist}
			/>
		),
		[rememberPlaylist],
	)

	const [refreshing, setRefreshing] = useState(false)
	const enable = useAppStore((state) => state.hasBilibiliCookie())

	const { data: userInfo } = usePersonalInformation()

	const {
		data: playlists,
		isPending: playlistsIsPending,
		isError: playlistsIsError,
		isRefetching: playlistsIsRefetching,
		refetch: refetchPlaylists,
	} = useGetFavoritePlaylists(userInfo?.mid)

	const mpFolder = playlists?.find((item) => item.title.startsWith('[mp]'))

	const {
		data: favoriteData,
		isError: isFavoriteDataError,
		isPending: isFavoriteDataPending,
		isRefetching: isFavoriteDataRefetching,
		fetchNextPage,
		refetch: refetchFavoriteData,
		hasNextPage,
	} = useInfiniteFavoriteList(mpFolder?.id)

	const keyExtractor = useCallback(
		(item: BilibiliFavoriteListContent) => item.bvid,
		[],
	)

	const onRefresh = async () => {
		setRefreshing(true)
		await Promise.all([refetchPlaylists(), refetchFavoriteData()])
		setRefreshing(false)
	}

	if (!enable) {
		return <TabDisable />
	}

	if (playlistsIsPending) {
		return <MultiPageVideosListSkeleton />
	}

	if (playlistsIsError) {
		return (
			<DataFetchingError
				text='加载失败'
				onRetry={() => onRefresh()}
			/>
		)
	}

	// 要先于内容的加载状态判断：没有 [mp] 收藏夹时内容查询不会发出，会一直停在 pending
	if (!mpFolder) {
		return (
			<View style={styles.noMpContainer}>
				<Text
					variant='titleMedium'
					style={styles.noMpText}
				>
					未找到分&thinsp;P&thinsp;视频收藏夹，请先创建一个收藏夹，并以&thinsp;[mp]&thinsp;开头
				</Text>
				{/* 收藏夹列表有 5 分钟 staleTime，创建 [mp] 收藏夹后需要能手动刷新 */}
				<Button
					mode='contained-tonal'
					onPress={() => refetchPlaylists()}
					loading={playlistsIsRefetching}
					disabled={playlistsIsRefetching}
					style={styles.noMpButton}
				>
					刷新
				</Button>
			</View>
		)
	}

	if (isFavoriteDataPending) {
		return <MultiPageVideosListSkeleton />
	}

	if (isFavoriteDataError) {
		return (
			<DataFetchingError
				text='加载失败'
				onRetry={() => onRefresh()}
			/>
		)
	}

	return (
		<View style={styles.container}>
			<View style={styles.headerContainer}>
				<Text
					variant='titleMedium'
					style={styles.headerTitle}
				>
					分P视频
				</Text>
				<Text variant='bodyMedium'>
					{favoriteData.pages[0]?.info?.media_count ?? 0}
					&thinsp;个分&thinsp;P&thinsp;视频
				</Text>
			</View>
			<LegendList
				ref={listRef}
				numColumns={columns}
				contentContainerStyle={{ paddingBottom: haveTrack ? 90 : 10 }}
				showsVerticalScrollIndicator={false}
				data={favoriteData.pages.flatMap((page) => page.medias ?? []) ?? []}
				renderItem={renderPlaylistItem}
				recycleItems
				keyExtractor={keyExtractor}
				refreshControl={
					<RefreshControl
						refreshing={
							refreshing || playlistsIsRefetching || isFavoriteDataRefetching
						}
						onRefresh={onRefresh}
						colors={[colors.primary]}
						progressViewOffset={50}
					/>
				}
				ListEmptyComponent={
					<Text style={styles.emptyList}>没有分&thinsp;P&thinsp;视频</Text>
				}
				onEndReached={hasNextPage ? () => fetchNextPage() : undefined}
			/>
		</View>
	)
})

const styles = StyleSheet.create({
	container: {
		flex: 1,
		marginHorizontal: 16,
	},
	headerContainer: {
		minHeight: 48,
		marginBottom: 8,
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		flexWrap: 'wrap',
		columnGap: 8,
	},
	headerTitle: {
		fontWeight: 'bold',
	},
	noMpContainer: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
	},
	noMpText: {
		textAlign: 'center',
	},
	noMpButton: {
		marginTop: 16,
	},
	emptyList: {
		textAlign: 'center',
	},
})

MultiPageVideosListComponent.displayName = 'MultiPageVideosListComponent'

export default MultiPageVideosListComponent
