import type { ExtractedPalette } from '@bbplayer/image-theme-colors'
import { Show, useValue } from '@legendapp/state/react'
import { useRouter } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import Animated, {
	Easing,
	clamp,
	FadeIn,
	FadeOut,
	useAnimatedStyle,
	withDelay,
	withSequence,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { PlayerControls } from '@/features/player/components/controls/PlayerControls'
import {
	PlayerDragArea,
	usePlayerExpansion,
} from '@/features/player/PlayerExpansion'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import { usePlayerQueueSheetStore } from '@/hooks/stores/usePlayerQueueSheetStore'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { isCompactSize, MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import * as Haptics from '@/utils/haptics'
import { storage } from '@/utils/mmkv'

import { PlayerSlider } from './PlayerSlider'
import { TrackInfo } from './PlayerTrackInfo'
import { TransitionIndicator } from './TransitionIndicator'

interface PlayerMainTabProps {
	jumpTo: (key: string) => void
	hasArtwork: boolean
	/** 宽屏双栏播放器：歌词常驻右栏，评论以侧边面板展示。 */
	embedded?: boolean
	onPresent: () => void
	/** 播放页已从封面提取的配色，过渡面板沿用同一套色 */
	palette?: ExtractedPalette | null
}

const SUBTITLES_HINT_DELAY = 600
const SUBTITLES_HINT_DURATION = 3500

/**
 * 首次进入播客模式时提示一次字幕页的位置：页面向左轻推两下再复位，并显示一行文字。
 * 用户可能在播放器内直接切换模式，所以以模式切换（而非页面进场）为触发时机。
 */
function usePodcastSubtitlesHint(enabled: boolean) {
	const { hintOffset: translateX } = usePlayerExpansion()
	const [visible, setVisible] = useState(false)

	useEffect(() => {
		if (!enabled || storage.getBoolean('podcast_subtitles_hint_shown')) return

		const showTimer = setTimeout(() => {
			storage.set('podcast_subtitles_hint_shown', true)
			setVisible(true)

			const easing = Easing.out(Easing.cubic)
			translateX.set(
				withSequence(
					withTiming(-40, { duration: 260, easing }),
					withTiming(0, { duration: 260, easing }),
					withDelay(120, withTiming(-24, { duration: 220, easing })),
					withTiming(0, { duration: 220, easing }),
				),
			)
		}, SUBTITLES_HINT_DELAY)

		const hideTimer = setTimeout(
			() => setVisible(false),
			SUBTITLES_HINT_DELAY + SUBTITLES_HINT_DURATION,
		)

		return () => {
			clearTimeout(showTimer)
			clearTimeout(hideTimer)
			translateX.set(0)
			setVisible(false)
		}
	}, [enabled, translateX])

	const animatedStyle = useAnimatedStyle(() => ({
		transform: [{ translateX: translateX.get() }],
	}))

	return { visible, animatedStyle }
}

const PlayerMainTab = memo(function PlayerMainTab({
	jumpTo,
	hasArtwork,
	onPresent,
	embedded = false,
	palette,
}: PlayerMainTabProps) {
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const { colors } = useTheme()
	const hasTrack = useHasCurrentTrack()

	const { active$, progress } = usePlayerExpansion()

	const controlsStyle = useAnimatedStyle(() => ({
		opacity: clamp((progress.value - 0.64) / 0.24, 0, 1),
	}))

	const subtitlesHint = usePodcastSubtitlesHint(
		useValue(
			() =>
				!embedded &&
				hasTrack &&
				playbackContextStore$.context.mode.get() === 'podcast' &&
				active$.get(),
		),
	)

	const [size, setSize] = useState({ width: 0, height: 0 })

	// 按播放区域自身的尺寸判断，双栏时左栏比整个页面窄。
	const compact = isCompactSize({
		width: size.width,
		height: size.height - insets.bottom,
	})

	const handleArtistPress = useCallback(() => {
		const artistId = usePlayerStore.getState().internalTrack?.artist?.remoteId

		if (artistId) {
			router.navigate({
				pathname: '/playlist/remote/uploader/[mid]',
				params: { mid: artistId },
			})
		}
	}, [router])

	const handlePressCover = useMemo(
		() =>
			embedded
				? undefined
				: () => {
						void Haptics.performHaptics(Haptics.AndroidHaptics.Context_Click)
						jumpTo('lyrics')
					},
		[embedded, jumpTo],
	)

	const handleOpenQueue = useCallback(() => {
		onPresent()
		void usePlayerQueueSheetStore.getState().open()
	}, [onPresent])

	if (!hasTrack) return null

	return (
		<Show if={playbackContextStore$.ready}>
			<Animated.View
				style={[styles.container, subtitlesHint.animatedStyle]}
				onLayout={({ nativeEvent }) => setSize(nativeEvent.layout)}
			>
				<PlayerDragArea style={{ flex: 1, minHeight: 0 }}>
					<TrackInfo
						onArtistPress={handleArtistPress}
						onPressCover={handlePressCover}
						hasArtwork={hasArtwork}
					/>
				</PlayerDragArea>

				<Animated.View
					style={[
						controlsStyle,
						{ paddingBottom: insets.bottom + (compact ? 8 : 20) },
						styles.controlsContainer,
					]}
				>
					{subtitlesHint.visible && (
						<Animated.View
							entering={FadeIn}
							exiting={FadeOut}
							pointerEvents='none'
							style={[
								styles.subtitlesHint,
								{ backgroundColor: colors.inverseSurface },
							]}
							testID='player-subtitles-hint'
						>
							<Text
								variant='labelLarge'
								style={{ color: colors.inverseOnSurface }}
							>
								左滑或点击封面查看字幕
							</Text>
						</Animated.View>
					)}
					<View style={styles.transitionSlot}>
						<TransitionIndicator palette={palette} />
					</View>
					<PlayerSlider />
					<PlayerDragArea>
						<PlayerControls
							commentsPane={embedded}
							compact={compact}
							onOpenQueue={handleOpenQueue}
						/>
					</PlayerDragArea>
				</Animated.View>
			</Animated.View>
		</Show>
	)
})

const styles = StyleSheet.create({
	container: {
		flex: 1,
		minHeight: 0,
		// 平板竖屏下保持播放区域的阅读宽度，避免控件散布到屏幕两端。
		width: '100%',
		maxWidth: MAX_WIDTH.player,
		alignSelf: 'center',
	},
	controlsContainer: {
		flexShrink: 0,
		paddingTop: 8,
		paddingHorizontal: 24,
	},
	// 给过渡指示器留固定位置：出现/消失都不挤动标题和滑块
	transitionSlot: {
		height: 30,
		alignItems: 'center',
		justifyContent: 'center',
	},
	// 悬浮在控件区上方，出现和消失都不挤动布局。
	subtitlesHint: {
		position: 'absolute',
		bottom: '100%',
		alignSelf: 'center',
		paddingHorizontal: 16,
		paddingVertical: 8,
		borderRadius: 999,
	},
})

PlayerMainTab.displayName = 'PlayerMainTab'

export default PlayerMainTab
