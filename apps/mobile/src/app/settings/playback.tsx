import {
	BUILTIN_EQ_PRESETS,
	Orpheus,
	useEqualizerEnabled,
} from '@bbplayer/orpheus'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useState } from 'react'
import { Platform, ScrollView, StyleSheet, View } from 'react-native'
import {
	Appbar,
	Icon,
	Text,
	TouchableRipple,
	useTheme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { MenuView } from '@/components/common/FunctionalMenu'
import IconButton from '@/components/common/IconButton'
import SettingsSectionTitle from '@/components/common/SettingsSectionTitle'
import UniversalSwitch from '@/components/common/UniversalSwitch'
import { useSettingsSplit } from '@/components/layout/SettingsNavigation'
import {
	formatAudioQualityLabel,
	getAudioQualityOption,
} from '@/constants/audioQuality'
import {
	findPresetDisplayName,
	parseCustomPresetsJson,
} from '@/features/equalizer/utils/customPresets'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import usePreferredAudioQuality from '@/hooks/player/usePreferredAudioQuality'
import useAppStore from '@/hooks/stores/useAppStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useMenuActions } from '@/hooks/ui/useMenuActions'
import { LIST_ITEM_BORDER_RADIUS } from '@/theme/dimensions'
import { toastAndLogError } from '@/utils/error-handling'

const CROSSFADE_DURATION_OPTIONS_MS = [2000, 4000, 6000, 8000, 10_000, 12_000]

export default function PlaybackSettingsPage() {
	const router = useRouter()
	const split = useSettingsSplit()
	const colors = useTheme().colors
	const insets = useSafeAreaInsets()
	const haveTrack = useCurrentTrack()

	const allowSimultaneousPlayback = useAppStore(
		(state) => state.settings.allowSimultaneousPlayback,
	)

	const openModal = useModalStore((state) => state.open)
	const canConfigureAudioQuality = Platform.OS === 'android'
	const audioQuality = usePreferredAudioQuality()
	const canConfigureEqualizer = Platform.OS === 'android'
	const equalizerEnabled = useEqualizerEnabled()

	const [equalizerPresetName, setEqualizerPresetName] = useState<string | null>(
		null,
	)

	useFocusEffect(
		useCallback(() => {
			if (!canConfigureEqualizer) return

			let cancelled = false

			void (async () => {
				try {
					const [nativeSettings, customPresetsJson] = await Promise.all([
						Orpheus.getEqualizerSettings(),
						Orpheus.getCustomEqualizerPresetsJson(),
					])

					if (cancelled) return

					setEqualizerPresetName(
						findPresetDisplayName(
							nativeSettings.activePresetId,
							BUILTIN_EQ_PRESETS,
							parseCustomPresetsJson(customPresetsJson),
						),
					)
				} catch (error) {
					if (!cancelled) {
						toastAndLogError('读取均衡器状态失败', error, 'Settings')
					}
				}
			})()

			return () => {
				cancelled = true
			}
		}, [canConfigureEqualizer]),
	)

	const defaultPlayerMode = useAppStore(
		(state) => state.settings.defaultPlayerMode,
	)

	const setSettings = useAppStore((state) => state.setSettings)

	const [enablePersistCurrentPosition, setEnablePersistCurrentPosition] =
		useState(Orpheus.restorePlaybackPositionEnabled)

	const [enableLoudnessNormalization, setEnableLoudnessNormalization] =
		useState(Orpheus.loudnessNormalizationEnabled)

	const [enableAutostartPlayOnStart, setEnableAutostartPlayOnStart] = useState(
		Orpheus.autoplayOnStartEnabled,
	)

	const canConfigureCrossfade = Platform.OS === 'android'

	const [enableCrossfade, setEnableCrossfade] = useState(
		() => canConfigureCrossfade && Orpheus.crossfadeEnabled,
	)

	const [crossfadeDurationMs, setCrossfadeDurationMs] = useState(() =>
		canConfigureCrossfade ? Orpheus.crossfadeDurationMs : 6000,
	)

	const updateCrossfadeDuration = (durationMs: number) => {
		try {
			Orpheus.crossfadeDurationMs = durationMs
		} catch (e) {
			toastAndLogError('设置失败', e, 'Settings')

			return
		}

		setCrossfadeDurationMs(durationMs)
	}

	const crossfadeMenuActions = useMenuActions(
		CROSSFADE_DURATION_OPTIONS_MS.map((durationMs) => ({
			title: `${durationMs / 1000} 秒`,
			state:
				crossfadeDurationMs === durationMs ? ('on' as const) : ('off' as const),
			onPress: () => updateCrossfadeDuration(durationMs),
		})),
	)

	const setDefaultPlayerMode = (mode: 'music' | 'podcast') => {
		setSettings({ defaultPlayerMode: mode })
	}

	const audioQualityLabel = formatAudioQualityLabel(audioQuality)

	const audioQualityDescription =
		getAudioQualityOption(audioQuality).description

	const menuActions = useMenuActions([
		{
			title: '音乐',
			state: defaultPlayerMode === 'music' ? 'on' : 'off',
			onPress: () => setDefaultPlayerMode('music'),
		},
		{
			title: '播客',
			state: defaultPlayerMode === 'podcast' ? 'on' : 'off',
			onPress: () => setDefaultPlayerMode('podcast'),
		},
	])

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<Appbar.Header>
				{!split && <Appbar.BackAction onPress={() => router.back()} />}
				<Appbar.Content title='播放设置' />
			</Appbar.Header>
			<ScrollView
				style={styles.scrollView}
				contentContainerStyle={[
					styles.scrollContent,
					{ paddingBottom: insets.bottom + (haveTrack ? 70 + 20 : 20) },
				]}
			>
				<SettingsSectionTitle
					title='播放行为'
					first
				/>
				<View style={styles.settingRow}>
					<View style={{ flexShrink: 1 }}>
						<Text>默认播放器</Text>
						<Text variant='bodySmall'>
							仅影响之后开始的播放，歌单可单独设置偏好。
						</Text>
					</View>
					<MenuView {...menuActions}>
						<IconButton
							icon='chevron-down'
							size={20}
						/>
					</MenuView>
				</View>
				{canConfigureAudioQuality && (
					<TouchableRipple
						testID='playback-audio-quality'
						borderless
						style={styles.navigationRow}
						onPress={() => openModal('AudioQuality', { scope: 'default' })}
					>
						<View style={styles.navigationRowContent}>
							<View style={styles.settingDescription}>
								<Text>默认音质</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									{audioQualityDescription}
								</Text>
							</View>
							<View style={styles.navigationRowValue}>
								<Text
									variant='labelLarge'
									numberOfLines={1}
								>
									{audioQualityLabel}
								</Text>
								<Icon
									source='chevron-right'
									size={20}
								/>
							</View>
						</View>
					</TouchableRipple>
				)}
				{canConfigureEqualizer && (
					<TouchableRipple
						testID='playback-equalizer'
						borderless
						style={styles.navigationRow}
						onPress={() => router.push('/settings/equalizer')}
					>
						<View style={styles.navigationRowContent}>
							<View style={styles.settingDescription}>
								<Text>均衡器（EQ）</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									{equalizerEnabled
										? `已开启${equalizerPresetName ? ` · ${equalizerPresetName}` : ''}`
										: '已关闭'}
								</Text>
							</View>
							<View style={styles.navigationRowValue}>
								<Icon
									source='chevron-right'
									size={20}
								/>
							</View>
						</View>
					</TouchableRipple>
				)}
				<View style={styles.settingRow}>
					<View style={styles.settingDescription}>
						<Text>响度均衡（实验性）</Text>
						<Text
							variant='bodySmall'
							style={{ color: colors.onSurfaceVariant }}
						>
							杜比全景声音轨可以直接交给系统或外接设备播放时，为保留全景声不做均衡。
						</Text>
					</View>
					<UniversalSwitch
						value={enableLoudnessNormalization}
						onValueChange={() => {
							try {
								Orpheus.loudnessNormalizationEnabled =
									!enableLoudnessNormalization
							} catch (e) {
								toastAndLogError('设置失败', e, 'Settings')

								return
							}

							setEnableLoudnessNormalization(!enableLoudnessNormalization)
						}}
					/>
				</View>
				{canConfigureCrossfade && (
					<>
						<View style={styles.settingRow}>
							<View style={styles.settingDescription}>
								<Text>歌曲间淡入淡出（实验性）</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									自动切到下一首时，上一首淡出的同时下一首淡入。单曲循环、倍速播放时不生效。
								</Text>
							</View>
							<UniversalSwitch
								value={enableCrossfade}
								onValueChange={() => {
									try {
										Orpheus.crossfadeEnabled = !enableCrossfade
									} catch (e) {
										toastAndLogError('设置失败', e, 'Settings')

										return
									}

									setEnableCrossfade(!enableCrossfade)
								}}
							/>
						</View>
						{enableCrossfade && (
							<View style={styles.settingRow}>
								<Text>淡入淡出时长</Text>
								<MenuView {...crossfadeMenuActions}>
									<View style={[styles.navigationRowValue, styles.menuValue]}>
										<Text variant='labelLarge'>
											{`${crossfadeDurationMs / 1000} 秒`}
										</Text>
										<Icon
											source='chevron-down'
											size={20}
										/>
									</View>
								</MenuView>
							</View>
						)}
					</>
				)}
				<View style={styles.settingRow}>
					<Text>允许与其他软件同时播放</Text>
					<UniversalSwitch
						value={allowSimultaneousPlayback}
						onValueChange={(value) => {
							setSettings({ allowSimultaneousPlayback: value })
						}}
					/>
				</View>

				<SettingsSectionTitle title='启动时行为' />
				<View style={styles.settingRow}>
					<Text>在应用启动时恢复上次播放进度</Text>
					<UniversalSwitch
						value={enablePersistCurrentPosition}
						onValueChange={() => {
							try {
								Orpheus.restorePlaybackPositionEnabled =
									!enablePersistCurrentPosition
							} catch (e) {
								toastAndLogError('设置失败', e, 'Settings')

								return
							}

							setEnablePersistCurrentPosition(!enablePersistCurrentPosition)
						}}
					/>
				</View>
				<View style={styles.settingRow}>
					<Text>软件启动时自动播放（易社死）</Text>
					<UniversalSwitch
						value={enableAutostartPlayOnStart}
						onValueChange={() => {
							try {
								Orpheus.autoplayOnStartEnabled = !enableAutostartPlayOnStart
							} catch (e) {
								toastAndLogError('设置失败', e, 'Settings')

								return
							}

							setEnableAutostartPlayOnStart(!enableAutostartPlayOnStart)
						}}
					/>
				</View>
			</ScrollView>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	scrollView: {
		flex: 1,
	},
	scrollContent: {
		paddingHorizontal: 25,
	},
	settingRow: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		marginTop: 16,
	},
	settingDescription: {
		flex: 1,
		flexShrink: 1,
		marginEnd: 12,
	},
	menuValue: {
		paddingHorizontal: 8,
		paddingVertical: 6,
	},
	navigationRow: {
		marginTop: 16,
		marginHorizontal: -12,
		borderRadius: LIST_ITEM_BORDER_RADIUS,
		paddingHorizontal: 12,
		paddingVertical: 10,
	},
	navigationRowContent: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
	},
	navigationRowValue: {
		flexDirection: 'row',
		alignItems: 'center',
		flexShrink: 0,
		gap: 2,
	},
})
