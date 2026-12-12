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
import { alert } from '@/components/modals/AlertModal'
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

	const [mixerBypassed, setMixerBypassed] = useState(
		() => canConfigureCrossfade && Orpheus.mixerBypassed,
	)

	const applyMixerBypass = (enabled: boolean) => {
		try {
			Orpheus.mixerBypassed = enabled
		} catch (error) {
			toastAndLogError('设置失败', error, 'Settings')

			return
		}

		setMixerBypassed(enabled)
	}

	const toggleMixerBypass = () => {
		if (mixerBypassed) {
			applyMixerBypass(false)

			return
		}

		alert(
			'完全绕过混音器',
			'开启后会完全回退到原始播放管线：不再经过混音器，智能过渡、整首歌的流式分析和过渡后评价都会停止，当前音频输出也会重建一次（可能有一瞬间的停顿）。如果你不知道你在干什么，请不要打开！',
			[
				{ text: '取消' },
				{ text: '仍然开启', onPress: () => applyMixerBypass(true) },
			],
			{ cancelable: true },
		)
	}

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
								<Text>智能过渡</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									自动切到下一首时，按节拍和人声挑选过渡方式。单曲循环、倍速播放时不生效。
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
						<TouchableRipple
							testID='playback-transition-debug'
							borderless
							disabled={!enableCrossfade}
							style={styles.navigationRow}
							onPress={() => router.navigate('/transition-debug')}
						>
							<View style={styles.navigationRowContent}>
								<View style={styles.settingDescription}>
									<Text
										style={{
											color: enableCrossfade
												? colors.onSurface
												: colors.onSurfaceDisabled,
										}}
									>
										智能过渡调试
									</Text>
									<Text
										variant='bodySmall'
										style={{
											color: enableCrossfade
												? colors.onSurfaceVariant
												: colors.onSurfaceDisabled,
										}}
									>
										查看每次过渡的候选、打分和结果。
									</Text>
								</View>
								<View style={styles.navigationRowValue}>
									<Icon
										source='chevron-right'
										size={20}
										color={
											enableCrossfade ? undefined : colors.onSurfaceDisabled
										}
									/>
								</View>
							</View>
						</TouchableRipple>
						<View style={styles.settingRow}>
							<View style={styles.settingDescription}>
								<Text>完全绕过混音器</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									完全回退到原始播放管线，不走混音器；智能过渡和过渡分析会一起停掉。如果你不知道你在干什么，请不要打开。
								</Text>
							</View>
							<UniversalSwitch
								value={mixerBypassed}
								onValueChange={toggleMixerBypass}
							/>
						</View>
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
