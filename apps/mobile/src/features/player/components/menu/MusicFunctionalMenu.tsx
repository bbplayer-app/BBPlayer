import { useEqualizerEnabled } from '@bbplayer/orpheus'
import { useRouter } from 'expo-router'
import { Platform } from 'react-native'
import { Divider, List } from 'react-native-paper'

import { formatAudioQualityLabel } from '@/constants/audioQuality'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import usePreferredAudioQuality from '@/hooks/player/usePreferredAudioQuality'
import { useModalStore } from '@/hooks/stores/useModalStore'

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

export function MusicFunctionalMenu({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	const router = useRouter()
	const currentTrack = useCurrentTrack()
	const equalizerEnabled = useEqualizerEnabled()
	const openModal = useModalStore((state) => state.open)
	const audioQualityLabel = formatAudioQualityLabel(usePreferredAudioQuality())

	return (
		<>
			<HighFreqRow style={{ paddingBottom: 12 }}>
				<HighFreqButton
					testID='player-menu-speed'
					icon='speedometer'
					label='倍速'
					onPress={() =>
						handleAction(() => openModal('PlaybackSpeed', undefined))
					}
				/>
				<HighFreqButton
					testID='player-menu-sleep-timer'
					icon='timer-outline'
					label='定时关闭'
					onPress={() => handleAction(() => openModal('SleepTimer', undefined))}
				/>
				<PlayerDownloadButton onAction={handleAction} />
			</HighFreqRow>
			{Platform.OS === 'android' && (
				<>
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
							handleAction(() => openModal('AudioQuality', { scope: 'track' }))
						}
					/>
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
						onPress={() =>
							handleAction(() => router.push('/settings/equalizer'))
						}
					/>
				</>
			)}
			<PlaybackStatusAction onAction={handleAction} />
			<PlayerModeSwitch onAction={handleAction} />
			<Divider />
			<SharedTrackActions onAction={handleAction} />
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
					handleAction(() => {
						if (!currentTrack) return
						openModal('ManualSearchLyrics', {
							uniqueKey: currentTrack.uniqueKey,
							initialQuery: currentTrack.title,
						})
					})
				}
			/>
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
					handleAction(() => {
						if (!currentTrack) return
						openModal('LyricsSelection', undefined)
					})
				}
			/>
			<ShareSongAction onAction={handleAction} />
		</>
	)
}
