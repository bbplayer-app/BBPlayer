import dayjs from 'dayjs'
import { memo } from 'react'
import { useColorScheme, View } from 'react-native'
import { Touchable } from 'react-native-gesture-handler'
import { Text, useTheme } from 'react-native-paper'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import useIsCurrentTrack from '@/hooks/player/useIsCurrentTrack'
import type { PlayHistoryEvent } from '@/hooks/queries/playHistory'
import { LIST_ITEM_COVER_SIZE } from '@/theme/dimensions'
import { resolveTrackCover } from '@/utils/imageUrl'
import { addToQueue } from '@/utils/player'
import { formatDurationToHHMMSS } from '@/utils/time'

interface PlayHistoryListItemProps {
	item: PlayHistoryEvent
}

export const PlayHistoryListItem = memo(function PlayHistoryListItem({
	item,
}: PlayHistoryListItemProps) {
	const { colors } = useTheme()
	const dark = useColorScheme() === 'dark'
	const isCurrentTrack = useIsCurrentTrack(item.track.uniqueKey)
	const playedAt = dayjs(item.startTime).format('YYYY-MM-DD HH:mm')
	const playedSeconds = formatDurationToHHMMSS(item.durationPlayed)
	const totalSeconds = formatDurationToHHMMSS(item.track.duration)

	return (
		<Touchable
			testID='play-history-item'
			accessibilityRole='button'
			accessibilityLabel={`${item.track.title}，${playedAt}，已播放 ${playedSeconds}，共 ${totalSeconds}`}
			androidRipple={{}}
			style={{
				backgroundColor: isCurrentTrack
					? dark
						? 'rgba(255, 255, 255, 0.12)'
						: 'rgba(0, 0, 0, 0.12)'
					: 'transparent',
				paddingVertical: 4,
				paddingHorizontal: 8,
			}}
			onPress={() => {
				if (isCurrentTrack) return

				void addToQueue({
					tracks: [item.track],
					clearQueue: false,
					playNow: true,
					playNext: false,
					startFromKey: item.track.uniqueKey,
				})
			}}
		>
			<View
				style={{
					flexDirection: 'row',
					alignItems: 'center',
					paddingHorizontal: 8,
					paddingVertical: 6,
				}}
			>
				<CoverWithPlaceHolder
					id={item.track.uniqueKey}
					title={item.track.title}
					cover={resolveTrackCover(item.track.uniqueKey, item.track.coverUrl)}
					size={LIST_ITEM_COVER_SIZE}
				/>

				<View style={{ marginLeft: 12, flex: 1, marginRight: 4 }}>
					<Text
						variant='bodyMedium'
						numberOfLines={1}
					>
						{item.track.title}
					</Text>
					<Text
						variant='bodySmall'
						numberOfLines={1}
						style={{ color: colors.onSurfaceVariant, marginTop: 1 }}
					>
						{item.track.artist?.name ?? '未知'} · {playedAt}
					</Text>
					<View
						style={{
							flexDirection: 'row',
							alignItems: 'center',
							marginTop: 2,
							gap: 6,
						}}
					>
						<Text
							variant='bodySmall'
							style={{ color: colors.onSurfaceVariant }}
						>
							已播 {playedSeconds} / {totalSeconds}
						</Text>
						<Text
							variant='bodySmall'
							style={{
								color: item.completed
									? colors.primary
									: colors.onSurfaceVariant,
								fontWeight: item.completed ? 'bold' : 'normal',
							}}
						>
							{item.completed ? '完整播放' : '未完整'}
						</Text>
					</View>
				</View>
			</View>
		</Touchable>
	)
})
