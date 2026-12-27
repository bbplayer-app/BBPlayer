import { useEqualizerEnabled } from '@bbplayer/orpheus'
import { useRouter } from 'expo-router'
import { memo } from 'react'
import { Platform } from 'react-native'
import { Divider, List } from 'react-native-paper'

import { formatAudioQualityLabel } from '@/constants/audioQuality'
import usePreferredAudioQuality from '@/hooks/player/usePreferredAudioQuality'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'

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

const SpeedButton = memo(function SpeedButton({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<HighFreqButton
			testID='player-menu-speed'
			icon='speedometer'
			label='倍速'
			onPress={() =>
				onAction(() =>
					useModalStore.getState().open('PlaybackSpeed', undefined),
				)
			}
		/>
	)
})

const SleepTimerButton = memo(function SleepTimerButton({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<HighFreqButton
			testID='player-menu-sleep-timer'
			icon='timer-outline'
			label='定时关闭'
			onPress={() =>
				onAction(() => useModalStore.getState().open('SleepTimer', undefined))
			}
		/>
	)
})

const DefaultAudioQualityItem = memo(function DefaultAudioQualityItem({
	onAction,
}: PlayerMenuContentProps) {
	const audioQualityLabel = formatAudioQualityLabel(usePreferredAudioQuality())

	return (
		<List.Item
			testID='player-menu-audio-quality'
			title='默认音质'
			description={audioQualityLabel}
			left={(props) => (
				<List.Icon
					{...props}
					icon='music-note'
				/>
			)}
			onPress={() =>
				onAction(() =>
					useModalStore.getState().open('AudioQuality', { scope: 'track' }),
				)
			}
		/>
	)
})

const EqualizerItem = memo(function EqualizerItem({
	onAction,
}: PlayerMenuContentProps) {
	const router = useRouter()
	const equalizerEnabled = useEqualizerEnabled()

	return (
		<List.Item
			testID='player-menu-equalizer'
			title='均衡器'
			description={equalizerEnabled ? '已开启' : '已关闭'}
			left={(props) => (
				<List.Icon
					{...props}
					icon='equalizer'
				/>
			)}
			onPress={() => onAction(() => router.push('/settings/equalizer'))}
		/>
	)
})

const SearchLyricsItem = memo(function SearchLyricsItem({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-search-lyrics'
			title='搜索歌词'
			left={(props) => (
				<List.Icon
					{...props}
					icon='magnify'
				/>
			)}
			onPress={() =>
				onAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (!currentTrack) return
					useModalStore.getState().open('ManualSearchLyrics', {
						uniqueKey: currentTrack.uniqueKey,
						initialQuery: currentTrack.title,
					})
				})
			}
		/>
	)
})

const ShareLyricsItem = memo(function ShareLyricsItem({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-share-lyrics'
			title='分享歌词'
			left={(props) => (
				<List.Icon
					{...props}
					icon='share-variant'
				/>
			)}
			onPress={() =>
				onAction(() => {
					if (!usePlayerStore.getState().internalTrack) return
					useModalStore.getState().open('LyricsSelection', undefined)
				})
			}
		/>
	)
})

export const MusicFunctionalMenu = memo(function MusicFunctionalMenu({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<>
			<HighFreqRow style={HIGH_FREQ_ROW_STYLE}>
				<SpeedButton onAction={onAction} />
				<SleepTimerButton onAction={onAction} />
				<PlayerDownloadButton onAction={onAction} />
			</HighFreqRow>
			<DefaultAudioQualityItem onAction={onAction} />
			{Platform.OS === 'android' && <EqualizerItem onAction={onAction} />}
			<PlaybackStatusAction onAction={onAction} />
			<PlayerModeSwitch onAction={onAction} />
			<Divider />
			<SharedTrackActions onAction={onAction} />
			<SearchLyricsItem onAction={onAction} />
			<ShareLyricsItem onAction={onAction} />
			<ShareSongAction onAction={onAction} />
		</>
	)
})
