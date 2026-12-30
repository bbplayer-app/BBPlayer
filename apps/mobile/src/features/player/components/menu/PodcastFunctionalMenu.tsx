import { RepeatMode } from '@bbplayer/orpheus'
import { useRouter } from 'expo-router'
import { memo } from 'react'
import { Divider, List, useTheme } from 'react-native-paper'

import useCurrentTrackSource from '@/hooks/player/useCurrentTrackSource'
import {
	useRepeatMode,
	setPlayerRepeatMode,
	setPlayerShuffleMode,
} from '@/hooks/player/usePlaybackOptions'
import { useShuffleMode } from '@/hooks/queries/orpheus'
import { usePlayerCommentsPaneStore } from '@/hooks/stores/usePlayerCommentsPaneStore'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { toastAndLogError } from '@/utils/error-handling'

import {
	HighFreqButton,
	HighFreqRow,
	PlayerDownloadButton,
	PlaybackStatusAction,
	PlayerModeSwitch,
	SharedTrackActions,
	ShareSongAction,
	type PlayerMenuContentProps,
} from './PlayerMenuContent'

const HIGH_FREQ_ROW_STYLE = { paddingBottom: 12 }

const PodcastCommentsButton = memo(function PodcastCommentsButton({
	onAction,
}: PlayerMenuContentProps) {
	const source = useCurrentTrackSource()
	const router = useRouter()
	const { isTwoPane } = useResponsiveLayout()

	if (source !== 'bilibili') return null

	return (
		<HighFreqButton
			testID='player-menu-comments'
			label='评论区'
			icon='comment-text-outline'
			onPress={() =>
				onAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (currentTrack?.source !== 'bilibili') return

					// 宽屏播放器里评论以侧边面板展示，不另开页面。
					if (isTwoPane) {
						usePlayerCommentsPaneStore.setState({ isOpen: true })

						return
					}

					router.navigate({
						pathname: '/comments/[bvid]',
						params: { bvid: currentTrack.bilibiliMetadata.bvid },
					})
				})
			}
		/>
	)
})

export const PodcastFunctionalMenu = memo(function PodcastFunctionalMenu({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<>
			<HighFreqRow style={HIGH_FREQ_ROW_STYLE}>
				<PlayerDownloadButton onAction={onAction} />
				<PodcastCommentsButton onAction={onAction} />
			</HighFreqRow>
			<PlayerModeSwitch onAction={onAction} />
			<PodcastPlaybackSettings />
			<PlaybackStatusAction onAction={onAction} />
			<Divider />
			<SharedTrackActions onAction={onAction} />
			<ShareSongAction onAction={onAction} />
		</>
	)
})

const report = (error: unknown) =>
	toastAndLogError('更新播放设置失败', error, 'Player.Mode')

const PodcastPlaybackSettings = memo(function PodcastPlaybackSettings() {
	const { data: shuffle = false } = useShuffleMode()
	const repeat = useRepeatMode()
	const { colors } = useTheme()

	return (
		<>
			<List.Item
				testID='player-menu-shuffle'
				title='随机播放'
				description={shuffle ? '开启' : '关闭'}
				left={(props) => (
					<List.Icon
						{...props}
						icon={shuffle ? 'shuffle-variant' : 'shuffle-disabled'}
						color={shuffle ? colors.primary : colors.onSurfaceVariant}
					/>
				)}
				onPress={() => {
					void setPlayerShuffleMode(!shuffle).catch(report)
				}}
			/>
			<List.Item
				testID='player-menu-repeat'
				title='循环模式'
				description={
					repeat === RepeatMode.OFF
						? '关闭循环'
						: repeat === RepeatMode.TRACK
							? '单曲循环'
							: '队列循环'
				}
				left={(props) => (
					<List.Icon
						{...props}
						icon={
							repeat === RepeatMode.OFF
								? 'repeat-off'
								: repeat === RepeatMode.TRACK
									? 'repeat-once'
									: 'repeat'
						}
						color={
							repeat !== RepeatMode.OFF
								? colors.primary
								: colors.onSurfaceVariant
						}
					/>
				)}
				onPress={() => {
					const next =
						repeat === RepeatMode.OFF
							? RepeatMode.TRACK
							: repeat === RepeatMode.TRACK
								? RepeatMode.QUEUE
								: RepeatMode.OFF

					void setPlayerRepeatMode(next).catch(report)
				}}
			/>
		</>
	)
})
