import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { useTheme } from 'react-native-paper'

import IconButton from '@/components/common/IconButton'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import { usePlaybackSpeed } from '@/hooks/player/usePlaybackOptions'
import { useSleepTimer } from '@/hooks/queries/orpheus'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { usePlayerChaptersSheetStore } from '@/hooks/stores/usePlayerChaptersSheetStore'
import { usePlayerCommentsPaneStore } from '@/hooks/stores/usePlayerCommentsPaneStore'
import { usePlayerQueueSheetStore } from '@/hooks/stores/usePlayerQueueSheetStore'
import { formatDurationToHHMMSS } from '@/utils/time'

import {
	MainPlaybackControls,
	SecondaryPlaybackControls,
} from './PlayerControlContent'

function SpeedButton() {
	const { colors } = useTheme()
	const speed = usePlaybackSpeed()

	return (
		<IconButton
			testID='podcast-control-speedometer'
			icon='speedometer'
			size={24}
			iconColor={colors.onSurfaceVariant}
			accessibilityLabel={`倍速，当前 ${speed} 倍`}
			onPress={() => useModalStore.getState().open('PlaybackSpeed', undefined)}
		/>
	)
}

function SleepTimerButton() {
	const { colors } = useTheme()
	const { data: sleepTimer } = useSleepTimer()
	const sleepEndTime = sleepTimer?.waiting ? null : sleepTimer?.endAt
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		if (!sleepEndTime) return
		const interval = setInterval(() => setNow(Date.now()), 1000)

		return () => clearInterval(interval)
	}, [sleepEndTime])

	const remaining = sleepEndTime
		? Math.max(0, Math.ceil((sleepEndTime - now) / 1000))
		: 0

	return (
		<IconButton
			testID='podcast-control-timer-outline'
			icon='timer-outline'
			size={24}
			iconColor={colors.onSurfaceVariant}
			accessibilityLabel={
				remaining > 0
					? `定时关闭，剩余 ${formatDurationToHHMMSS(remaining)}`
					: sleepTimer?.waiting
						? '播完当前曲目后停止'
						: '定时关闭'
			}
			onPress={() => useModalStore.getState().open('SleepTimer', undefined)}
		/>
	)
}

export function PodcastControls({
	commentsPane = false,
	compact = false,
}: {
	/** 仅宽屏播放器提供：以侧边面板展示评论。 */
	commentsPane?: boolean
	compact?: boolean
}) {
	const { colors } = useTheme()
	const currentTrack = useCurrentTrack()
	// 只有 B 站曲目有评论区，本地曲目不显示入口。
	const showComments = commentsPane && currentTrack?.source === 'bilibili'

	const commentsOpen = usePlayerCommentsPaneStore(
		(state) => showComments && state.isOpen,
	)

	const actions = [
		{
			icon: 'book-open-page-variant-outline',
			accessibilityLabel: '打开章节列表',
			onPress: () => {
				void usePlayerChaptersSheetStore.getState().open()
			},
		},
		...(showComments
			? [
					{
						icon: 'comment-text-outline',
						accessibilityLabel: '打开评论',
						onPress: () => usePlayerCommentsPaneStore.getState().toggle(),
						selected: commentsOpen,
					},
				]
			: []),
		{
			icon: 'format-list-bulleted',
			accessibilityLabel: '打开播放队列',
			onPress: () => {
				void usePlayerQueueSheetStore.getState().open()
			},
		},
	]

	return (
		<View>
			<View style={{ marginTop: compact ? 8 : 24 }}>
				<MainPlaybackControls
					podcast
					size={compact ? 'compact' : 'normal'}
				/>
			</View>
			<SecondaryPlaybackControls compact={compact}>
				<SpeedButton />
				<SleepTimerButton />
				{actions.map((action) => (
					<IconButton
						testID={`podcast-control-${action.icon}`}
						key={action.icon}
						icon={action.icon}
						size={24}
						iconColor={
							'selected' in action && action.selected
								? colors.primary
								: colors.onSurfaceVariant
						}
						onPress={action.onPress}
						accessibilityLabel={action.accessibilityLabel}
					/>
				))}
			</SecondaryPlaybackControls>
		</View>
	)
}
