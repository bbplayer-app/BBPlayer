import { LegendList } from '@legendapp/list/react-native'
import { useRouter } from 'expo-router'
import { useCallback, useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import { Appbar, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { PlayHistoryListItem } from '@/features/history/PlayHistoryListItem'
import { TrackListItemSkeletonGroup } from '@/features/playlist/skeletons/PlaylistSkeleton'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import {
	type PlayHistoryEvent,
	usePlayHistoryTimeline,
} from '@/hooks/queries/playHistory'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'

const PAGE_SIZE = 30

const renderItem = ({ item }: { item: PlayHistoryEvent }) => (
	<PlayHistoryListItem item={item} />
)

export default function PlayHistoryPage() {
	const isListReady = useScreenTransitionReady()
	const { colors } = useTheme()
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const haveTrack = useCurrentTrack()

	const {
		data: historyData,
		isLoading,
		isError,
		fetchNextPage,
		hasNextPage,
		isFetchingNextPage,
	} = usePlayHistoryTimeline(PAGE_SIZE)

	const events = useMemo(
		() => historyData?.pages.flatMap((page) => page.items) ?? [],
		[historyData],
	)

	const showSkeleton = isLoading || !isListReady

	const keyExtractor = useCallback(
		(item: PlayHistoryEvent) => String(item.id),
		[],
	)

	const onEndReached = () => {
		if (hasNextPage && !isFetchingNextPage) {
			void fetchNextPage()
		}
	}

	const renderContent = () => {
		if (showSkeleton) {
			return (
				<TrackListItemSkeletonGroup
					count={3}
					animate={isListReady}
				/>
			)
		}

		if (isError) {
			return (
				<View style={styles.centeredContainer}>
					<Text>加载失败</Text>
				</View>
			)
		}

		if (events.length === 0) {
			return (
				<View style={styles.centeredContainer}>
					<Text variant='bodyLarge'>暂无播放记录</Text>
					<Text
						variant='bodySmall'
						style={[styles.emptyHint, { color: colors.onSurfaceVariant }]}
					>
						播放歌曲后，每一次播放的时间和秒数都会记录在这里
					</Text>
				</View>
			)
		}

		return (
			<LegendList
				testID='play-history-list'
				data={events}
				renderItem={renderItem}
				keyExtractor={keyExtractor}
				recycleItems
				contentContainerStyle={{
					paddingBottom: haveTrack ? 70 + insets.bottom : insets.bottom,
				}}
				onEndReached={onEndReached}
				onEndReachedThreshold={0.8}
				showsVerticalScrollIndicator={false}
				ListFooterComponent={
					isFetchingNextPage ? (
						<TrackListItemSkeletonGroup
							count={1}
							animate
						/>
					) : !hasNextPage ? (
						<Text
							variant='bodyMedium'
							style={[styles.footerText, { color: colors.onSurfaceVariant }]}
						>
							已经到底啦
						</Text>
					) : null
				}
			/>
		)
	}

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<Appbar.Header elevated>
				<Appbar.BackAction onPress={() => router.back()} />
				<Appbar.Content title='播放历史' />
			</Appbar.Header>
			<View style={styles.contentContainer}>{renderContent()}</View>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	centeredContainer: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
		paddingHorizontal: 32,
	},
	emptyHint: {
		marginTop: 8,
		textAlign: 'center',
	},
	footerText: {
		textAlign: 'center',
		paddingTop: 10,
	},
	contentContainer: {
		flex: 1,
	},
})
