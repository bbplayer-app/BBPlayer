import { LegendList } from '@legendapp/list/react-native'
import { useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { StyleSheet, View, useWindowDimensions } from 'react-native'
import { Appbar, Surface, Text, useTheme } from 'react-native-paper'
import Animated, {
	Easing,
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { HistoryListItem } from '@/features/history/HistoryListItem'
import { TrackListItemSkeletonGroup } from '@/features/playlist/skeletons/PlaylistSkeleton'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import {
	usePlayCountHistoryPaginated,
	useTotalPlaybackDuration,
} from '@/hooks/queries/db/track'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import type { Track } from '@/types/core/media'

interface HistoryItemData {
	track: Track
	playCount: number
}

const DIGIT_STRIP = '0\n1\n2\n3\n4\n5\n6\n7\n8\n9'

function DurationDigit({
	digit,
	lineHeight,
}: {
	digit: number
	lineHeight: number
}) {
	const { colors, fonts } = useTheme()
	const position = useSharedValue(0)

	useEffect(() => {
		position.value = withTiming(digit, {
			duration: 850,
			easing: Easing.inOut(Easing.cubic),
		})
	}, [digit, position])

	const style = useAnimatedStyle(() => ({
		transform: [{ translateY: -position.value * lineHeight }],
	}))

	return (
		<Animated.Text
			allowFontScaling={false}
			style={[
				fonts.headlineMedium,
				styles.digit,
				{ color: colors.primary, lineHeight, height: lineHeight * 10 },
				style,
			]}
		>
			{DIGIT_STRIP}
		</Animated.Text>
	)
}

function PlaybackDurationFlow({
	seconds,
	ready,
}: {
	seconds: number
	ready: boolean
}) {
	const { colors, fonts } = useTheme()
	const { scale } = useWindowDimensions()
	const [laidOut, setLaidOut] = useState(false)
	// 每行对齐物理像素，避免多行文字的取整误差累积到末位。
	const lineHeight = Math.ceil(fonts.headlineMedium.lineHeight * scale) / scale
	const hours = Math.floor(seconds / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const remainingSeconds = seconds % 60

	const time = [hours, minutes, remainingSeconds]
		.map((value) => String(value).padStart(2, '0'))
		.join(':')

	return (
		<View
			style={[styles.totalDurationFlow, { height: lineHeight }]}
			onLayout={() => setLaidOut(true)}
			accessible
			accessibilityLabel={`${hours}小时${minutes}分${remainingSeconds}秒`}
		>
			{Array.from(time, (char, index) => {
				const place = time.length - index

				return char === ':' ? (
					<Text
						key={place}
						variant='headlineMedium'
						allowFontScaling={false}
						style={{ color: colors.primary, lineHeight }}
					>
						:
					</Text>
				) : (
					<DurationDigit
						key={place}
						digit={ready && laidOut ? Number(char) : 0}
						lineHeight={lineHeight}
					/>
				)
			})}
		</View>
	)
}

const renderItem = ({
	item,
	index,
}: {
	item: HistoryItemData
	index: number
}) => (
	<HistoryListItem
		item={item}
		index={index}
	/>
)

export default function OverallHistoryPage() {
	const isListReady = useScreenTransitionReady()
	const { colors } = useTheme()
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const haveTrack = useHasCurrentTrack()

	const {
		data: historyData,
		isLoading: isHistoryLoading,
		isError: isHistoryError,
		fetchNextPage,
		hasNextPage,
		isFetchingNextPage,
	} = usePlayCountHistoryPaginated(30, true, 15)

	const showSkeleton = isHistoryLoading || !isListReady

	const { data: totalDurationData, isError: isTotalDurationError } =
		useTotalPlaybackDuration(true)

	const allTracks = useMemo(() => {
		return historyData?.pages.flatMap((page) => page.items) ?? []
	}, [historyData])

	const totalDuration =
		!isTotalDurationError && Number.isFinite(totalDurationData)
			? Math.max(0, Math.floor(totalDurationData ?? 0))
			: 0

	const keyExtractor = useCallback(
		(item: HistoryItemData) => item.track.uniqueKey,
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
					count={2}
					animate={isListReady}
				/>
			)
		}

		if (isHistoryError) {
			return (
				<View style={styles.centeredContainer}>
					<Text>加载失败</Text>
				</View>
			)
		}

		if (allTracks.length === 0) {
			return (
				<View style={styles.centeredContainer}>
					<Text>暂无数据</Text>
				</View>
			)
		}

		return (
			<LegendList
				data={allTracks}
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
				<Appbar.Content title='全部统计' />
			</Appbar.Header>
			{(showSkeleton || (allTracks.length > 0 && !isTotalDurationError)) && (
				<Surface
					style={styles.totalDurationSurface}
					elevation={2}
				>
					<Text variant='titleMedium'>总计听歌时长</Text>
					<PlaybackDurationFlow
						seconds={totalDuration}
						ready={isListReady}
					/>
					<Text
						variant='bodySmall'
						style={[
							styles.totalDurationSubText,
							{ color: colors.onSurfaceVariant },
						]}
					>
						（仅统计完整播放的歌曲）
					</Text>
				</Surface>
			)}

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
	},
	footerText: {
		textAlign: 'center',
		paddingTop: 10,
	},
	totalDurationSurface: {
		marginHorizontal: 16,
		marginTop: 16,
		marginBottom: 8,
		paddingVertical: 16,
		borderRadius: 12,
		alignItems: 'center',
	},
	totalDurationFlow: {
		marginTop: 8,
		flexDirection: 'row',
		justifyContent: 'center',
		alignItems: 'flex-start',
		overflow: 'hidden',
	},
	digit: {
		includeFontPadding: false,
		fontVariant: ['tabular-nums'],
		flexShrink: 0,
	},
	totalDurationSubText: {
		marginTop: 4,
	},
	contentContainer: {
		flex: 1,
	},
})
