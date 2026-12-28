import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useState } from 'react'
import { RefreshControl, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'

import { DataFetchingError } from '@/features/library/shared/DataFetchingError'
import TabDisable from '@/features/library/shared/TabDisabled'
import { useLibraryGrid } from '@/features/library/shared/useLibraryGrid'
import { usePlaylistReturnTarget } from '@/features/library/shared/usePlaylistReturnTarget'
import { CollectionListSkeleton } from '@/features/library/skeletons/LibraryTabSkeleton'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import { useInfiniteCollectionsList } from '@/hooks/queries/bilibili/favorite'
import { usePersonalInformation } from '@/hooks/queries/bilibili/user'
import useAppStore from '@/hooks/stores/useAppStore'
import type { BilibiliCollection } from '@/types/apis/bilibili'

import CollectionListItem from './CollectionListItem'

const CollectionListComponent = memo(() => {
	const { colors } = useTheme()
	const { columns } = useLibraryGrid()
	const haveTrack = useHasCurrentTrack()
	const { listRef, rememberPlaylist } = usePlaylistReturnTarget(haveTrack)

	const renderCollectionItem = useCallback(
		({ item }: { item: BilibiliCollection }) => (
			<CollectionListItem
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
		data: collections,
		isPending: collectionsIsPending,
		isError: collectionsIsError,
		isRefetching: collectionsIsRefetching,
		refetch,
		hasNextPage,
		fetchNextPage,
	} = useInfiniteCollectionsList(Number(userInfo?.mid))

	const keyExtractor = useCallback(
		(item: BilibiliCollection) => item.id.toString(),
		[],
	)

	const onRefresh = async () => {
		setRefreshing(true)
		await refetch()
		setRefreshing(false)
	}

	if (!enable) {
		return <TabDisable />
	}

	if (collectionsIsPending) {
		return <CollectionListSkeleton />
	}

	if (collectionsIsError) {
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
					我的合集/收藏夹追更
				</Text>
				<Text variant='bodyMedium'>
					{collections.pages[0]?.count ?? 0}
					{'\u2009'}个追更
				</Text>
			</View>
			<LegendList
				ref={listRef}
				numColumns={columns}
				data={collections.pages.flatMap((page) => page.list)}
				renderItem={renderCollectionItem}
				recycleItems
				refreshControl={
					<RefreshControl
						refreshing={refreshing || collectionsIsRefetching}
						onRefresh={onRefresh}
						colors={[colors.primary]}
						progressViewOffset={50}
					/>
				}
				keyExtractor={keyExtractor}
				contentContainerStyle={{ paddingBottom: haveTrack ? 90 : 10 }}
				showsVerticalScrollIndicator={false}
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
})

CollectionListComponent.displayName = 'CollectionListComponent'

export default CollectionListComponent
