import { Orpheus, useAdjacentTracks } from '@bbplayer/orpheus'
import { useValue } from '@legendapp/state/react'
import { Image, useImage } from 'expo-image'
import { useRouter, useSegments } from 'expo-router'
import {
	memo,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
} from 'react'
import type { ViewInstance } from 'react-native'
import {
	Platform,
	Pressable,
	StyleSheet,
	useWindowDimensions,
	View,
} from 'react-native'
import { EaseView } from 'react-native-ease'
import {
	useTapGesture,
	usePanGesture,
	useCompetingGestures,
	GestureDetector,
	Touchable,
} from 'react-native-gesture-handler'
import { Icon, Text, useTheme } from 'react-native-paper'
import Animated, {
	clamp,
	cancelAnimation,
	useAnimatedStyle,
	useDerivedValue,
	useReducedMotion,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import ExpandedPlayer from '@/features/player/ExpandedPlayer'
import {
	settlePlayer,
	PlaybackClock,
	usePlaybackClock,
	usePlayerExpansion,
} from '@/features/player/PlayerExpansion'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import useStablePlaybackIndicator from '@/hooks/player/useStablePlaybackIndicator'
import {
	nowPlayingBarStore$,
	shouldHideNowPlayingBar,
} from '@/hooks/stores/nowPlayingBarStore'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import useAppStore from '@/hooks/stores/useAppStore'
import { usePlayerQueueSheetStore } from '@/hooks/stores/usePlayerQueueSheetStore'
import { NativeTabRailWidthContext } from '@/hooks/ui/useResponsiveLayout'
import { markPlaybackPaused } from '@/lib/player/playbackSession'
import {
	NOW_PLAYING_BAR_HEIGHT,
	NOW_PLAYING_BAR_MARGIN,
	SQUIRCLE_RADIUS_RATIO,
} from '@/theme/dimensions'
import * as Haptics from '@/utils/haptics'
import { resolveBilibiliImageUrl, resolveTrackCover } from '@/utils/imageUrl'

const ProgressBar = memo(function ProgressBar() {
	const { position: sharedProgress, duration: sharedDuration } =
		usePlaybackClock()

	const sharedTrackViewWidth = useSharedValue(0)
	const trackViewRef = useRef<ViewInstance>(null)
	const { colors } = useTheme()

	const animatedStyle = useAnimatedStyle(() => {
		const progressRatio = Math.min(
			sharedProgress.value / Math.max(sharedDuration.value, 1),
			1,
		)

		// 靠 transform 实现滑动效果，避免掉 reflow
		return {
			transform: [
				{
					translateX: (progressRatio - 1) * sharedTrackViewWidth.value,
				},
			],
		}
	})

	useLayoutEffect(() => {
		trackViewRef.current?.measure((_x, _y, width) => {
			sharedTrackViewWidth.set(width)
		})
	}, [sharedTrackViewWidth, trackViewRef])

	return (
		<View style={styles.progressBarContainer}>
			<View
				ref={trackViewRef}
				style={[
					styles.progressBarTrack,
					// { backgroundColor: colors.outlineVariant },
				]}
			>
				<Animated.View
					style={[
						animatedStyle,
						styles.progressBarIndicator,
						{ backgroundColor: colors.primary },
					]}
				/>
			</View>
		</View>
	)
})

// 按显示的图标决定操作：短暂缓冲时原生 isPlaying 会变成 false，但图标仍是暂停，点了应该暂停
const playPause = async (showingPause: boolean) => {
	void Haptics.performHaptics(Haptics.AndroidHaptics.Context_Click)

	if (showingPause) {
		markPlaybackPaused()
		void Orpheus.pause()
	} else {
		await Orpheus.play()
	}
}

function PlayerContainer() {
	const hasTrack = useHasCurrentTrack()

	return hasTrack ? (
		<PlaybackClock>
			<PlayerContent />
		</PlaybackClock>
	) : null
}

const PlayerContent = memo(function PlayerContent() {
	const { colors } = useTheme()
	const { isPlaying, isBuffering } = useStablePlaybackIndicator()
	const currentTrack = useCurrentTrack()
	const router = useRouter()
	const insets = useSafeAreaInsets()

	const {
		contentRef,
		miniTitlePosition,
		progress,
		closing,
		origin$,
		cover,
		title,
		active$,
		scrollX,
		hintOffset,
		titleTravel,
		titleHandoff,
	} = usePlayerExpansion()

	const origin = useValue(origin$)
	const active = useValue(active$)

	const { width: windowWidth, height } = useWindowDimensions()

	const currentTrackCover = resolveBilibiliImageUrl(
		currentTrack
			? resolveTrackCover(currentTrack.uniqueKey, currentTrack.coverUrl)
			: null,
	)

	const coverRef = useImage(currentTrackCover ?? '')
	const podcast = useValue(playbackContextStore$.context.mode) === 'podcast'
	const hiddenScreenActive = useValue(nowPlayingBarStore$.hiddenScreenActive)
	const segments = useSegments()

	const isVisible =
		currentTrack !== null &&
		(active ||
			origin !== null ||
			segments[0] === 'player' ||
			(!hiddenScreenActive && !shouldHideNowPlayingBar(segments.join('/'))))

	const backgroundColor = useValue(nowPlayingBarStore$.backgroundColor)
	const tabBarHeight = useValue(nowPlayingBarStore$.bottomTabBarHeight)
	// 宽屏导航栏常驻根布局，所有显示播放条的页面都给它让出同样的宽度。
	const railWidth = useContext(NativeTabRailWidthContext)

	const retainedBottomTabBarHeight = useValue(
		nowPlayingBarStore$.retainedBottomTabBarHeight,
	)

	const bottomBarHeight =
		segments[0] === '(tabs)'
			? tabBarHeight
			: segments[0] === 'modal'
				? retainedBottomTabBarHeight
				: 0

	const nowPlayingBarStyle = useAppStore((s) => s.settings.nowPlayingBarStyle)
	const pureWhiteBackground = useAppStore((s) => s.settings.pureWhiteBackground)

	const finalPlayingIndicator = isPlaying ? 'pause' : 'play'

	const {
		adjacent: { previous: prevTrack, next: nextTrack },
		refresh: refreshAdjacent,
	} = useAdjacentTracks()

	useEffect(() => {
		refreshAdjacent()
	}, [refreshAdjacent])

	const hasPrevSv = useSharedValue(false)
	const hasNextSv = useSharedValue(false)

	useEffect(() => {
		hasPrevSv.set(prevTrack != null)
		hasNextSv.set(nextTrack != null)
	}, [hasPrevSv, hasNextSv, prevTrack, nextTrack])

	const dragOffset = useSharedValue(0)
	const hapticFired = useSharedValue(0)

	const normalOpacity = useAnimatedStyle(() => ({
		opacity: 1 - Math.min(Math.abs(dragOffset.value) / 40, 1),
	}))

	const prevIndicatorOpacity = useAnimatedStyle(() => ({
		opacity: Math.min(Math.max(dragOffset.value / 40, 0), 1),
	}))

	const nextIndicatorOpacity = useAnimatedStyle(() => ({
		opacity: Math.min(Math.max(-dragOffset.value / 40, 0), 1),
	}))

	const playerStyle =
		nowPlayingBarStyle === 'bottom'
			? [styles.nowPlayingBarBottom]
			: [styles.nowPlayingBarFloat]

	// 根级覆盖层使用原生 Tab 栏的完整高度，安全区只补一次。
	const isDocked = nowPlayingBarStyle === 'bottom' && Platform.OS !== 'ios'

	const bottomMargin =
		origin?.bottom ??
		(isDocked
			? bottomBarHeight
			: Math.max(bottomBarHeight, insets.bottom) + NOW_PLAYING_BAR_MARGIN)

	const bottomPadding =
		origin?.padding ?? (isDocked && bottomBarHeight === 0 ? insets.bottom : 0)

	const floating = nowPlayingBarStyle === 'float'
	const left = insets.left + railWidth + (floating ? 20 : 0)
	const right = insets.right + (floating ? 20 : 0)
	const barHeight = NOW_PLAYING_BAR_HEIGHT[nowPlayingBarStyle] + bottomPadding

	const barColor =
		origin?.color ??
		(pureWhiteBackground
			? colors.background
			: (backgroundColor ?? colors.elevation.level2))

	const centerY = height - bottomMargin - (barHeight + bottomPadding) / 2
	const imageX = left + (floating ? 0 : 20) + 24

	const titleX = imageX + 36
	const titleY = centerY - 20

	useLayoutEffect(() => {
		miniTitlePosition.set({ x: titleX, y: titleY })
	}, [miniTitlePosition, titleX, titleY])

	const openPlayer = useCallback(() => {
		if (origin$.peek() || active$.peek()) return
		origin$.set({
			bottom: bottomMargin,
			padding: bottomPadding,
			color: barColor,
		})
		router.navigate('/player')
	}, [active$, origin$, bottomMargin, bottomPadding, barColor, router])

	const distance = height * 0.72
	const start = useSharedValue(0)

	const expand = usePanGesture({
		activeOffsetY: -10,
		failOffsetX: [-12, 12],
		onActivate: () => {
			'worklet'
			closing.set(false)
			cancelAnimation(progress)
			start.value = progress.value
			scheduleOnRN(openPlayer)
		},
		onUpdate: (event) => {
			'worklet'
			progress.set(clamp(start.value - event.translationY / distance, 0, 1))
		},
		onDeactivate: (event) => {
			'worklet'
			const velocity = event.canceled ? 0 : -event.velocityY / distance
			settlePlayer(
				progress,
				closing,
				progress.value + velocity * 0.18 > 0.35,
				velocity,
			)
		},
	})

	const SWIPE_THRESHOLD = 80

	const panGesture = usePanGesture({
		activeOffsetX: [-10, 10],
		failOffsetY: [-20, 20],
		onUpdate: (e) => {
			'worklet'

			if (
				(e.translationX > 0 && !hasPrevSv.value) ||
				(e.translationX < 0 && !hasNextSv.value)
			) {
				return
			}

			dragOffset.set(e.translationX)

			if (
				e.translationX > SWIPE_THRESHOLD &&
				hapticFired.value !== 1 &&
				hasPrevSv.value
			) {
				hapticFired.set(1)
				scheduleOnRN(
					Haptics.performHaptics,
					Haptics.AndroidHaptics.Context_Click,
				)
			} else if (
				e.translationX < -SWIPE_THRESHOLD &&
				hapticFired.value !== -1 &&
				hasNextSv.value
			) {
				hapticFired.set(-1)
				scheduleOnRN(
					Haptics.performHaptics,
					Haptics.AndroidHaptics.Context_Click,
				)
			}
		},
		onDeactivate: () => {
			'worklet'

			if (dragOffset.value > SWIPE_THRESHOLD && hasPrevSv.value) {
				scheduleOnRN(() => void Orpheus.skipToPrevious())
			} else if (dragOffset.value < -SWIPE_THRESHOLD && hasNextSv.value) {
				scheduleOnRN(() => void Orpheus.skipToNext())
			}

			dragOffset.set(withTiming(0))
			hapticFired.set(0)
		},
	})

	const outerTap = useTapGesture({
		onDeactivate: (e) => {
			if (!e.canceled) {
				scheduleOnRN(openPlayer)
				settlePlayer(progress, closing, true)
			}
		},
	})

	const combinedGesture = useCompetingGestures(expand, panGesture, outerTap)

	const miniFade = useAnimatedStyle(() => ({
		opacity: clamp(1 - progress.value * 5, 0, 1),
	}))

	// 控件高度固定，只有背景延伸到手势区，避免切换 Tab 栏时先跳动一个安全区高度。
	const reduceMotion = useReducedMotion()
	const contentBottom = bottomMargin + bottomPadding

	const surfaceInset = useDerivedValue(() =>
		reduceMotion ? bottomPadding : withTiming(bottomPadding, { duration: 240 }),
	)

	const surface = useAnimatedStyle(() => {
		const p = progress.value

		return {
			backgroundColor: barColor,
			opacity: 1 - clamp((p - 0.25) / 0.25, 0, 1),
			top: -(height - bottomMargin - barHeight) * p,
			bottom: -surfaceInset.value - bottomMargin * p,
			left: -left * p,
			right: -right * p,
			borderTopLeftRadius: 24 * (1 - p),
			borderTopRightRadius: 24 * (1 - p),
			borderBottomLeftRadius: floating ? 24 * (1 - p) : 0,
			borderBottomRightRadius: floating ? 24 * (1 - p) : 0,
		}
	})

	// 外层只负责裁剪，内部始终保留完整的屏幕尺寸和坐标系。
	const barTop = height - bottomMargin - barHeight

	const sheet = useAnimatedStyle(() => {
		const remaining = 1 - progress.value

		return {
			top: barTop * remaining,
			bottom: bottomMargin * remaining,
			left: left * remaining,
			right: right * remaining,
			borderTopLeftRadius: 24 * remaining,
			borderTopRightRadius: 24 * remaining,
			borderBottomLeftRadius: floating ? 24 * remaining : 0,
			borderBottomRightRadius: floating ? 24 * remaining : 0,
			opacity: progress.value > 0 ? 1 : 0,
		}
	})

	const body = useAnimatedStyle(() => {
		const remaining = 1 - progress.value

		return {
			opacity: clamp((progress.value - 0.31) / 0.4, 0, 1),
			transform: [
				{ translateX: -left * remaining },
				{ translateY: -barTop * remaining },
			],
		}
	})

	// 按大图布局再缩到播放条尺寸，避免原生图片组件按 48dp 解码后再放大。
	const artworkSize = Math.min(windowWidth, height, 480)

	const hasArtwork = !!coverRef
	const pageWidth = windowWidth - insets.left - insets.right

	const imageStyle = useAnimatedStyle(() => {
		const p = progress.value
		const target = cover.value
		const size = target.size || Math.min(windowWidth - 120, height * 0.34)
		const x = target.size ? target.x : windowWidth / 2
		const y = target.size ? target.y : height * 0.32
		// 起步时先向上移出文字行，再逐渐加快横移和放大。
		const growth = p * p * (2 - p)
		const scale = (48 + (size - 48) * growth) / artworkSize

		return {
			opacity:
				pureWhiteBackground || !hasArtwork || target.size === 0
					? 1 - clamp((p - 0.8) / 0.2, 0, 1)
					: 1,
			borderRadius:
				artworkSize *
				((floating ? 0.5 : 0.25) * (1 - p) +
					(podcast ? SQUIRCLE_RADIUS_RATIO : 0.5) * p),
			borderWidth: clamp(1 - p * 6, 0, 1) / scale,
			transform: [
				{
					translateX:
						(x - imageX - scrollX.value * pageWidth + hintOffset.value) *
						growth,
				},
				{ translateY: (y - centerY) * p },
				{ scale },
			],
		}
	})

	const textStyle = useAnimatedStyle(() => {
		const travel = titleTravel.value
		const x = title.value.x || 24
		const y = title.value.y || height * 0.56

		return {
			transform: [
				{ translateX: (x - titleX) * travel },
				{ translateY: (y - titleY) * travel },
			],
		}
	})

	const miniTitle = useAnimatedStyle(() => ({
		opacity: 1 - titleHandoff.value,
		transform: [{ scale: 1 + (22 / 14 - 1) * titleTravel.value }],
	}))

	return (
		<>
			<Animated.View
				pointerEvents={active ? 'auto' : 'none'}
				aria-hidden={!active}
				style={[
					{
						position: 'absolute',
						overflow: 'hidden',
						backgroundColor: barColor,
					},
					sheet,
				]}
			>
				<Animated.View
					ref={contentRef}
					collapsable={false}
					style={[{ width: windowWidth, height }, body]}
				>
					<ExpandedPlayer
						currentTrackCover={currentTrackCover}
						coverRef={coverRef}
					/>
				</Animated.View>
			</Animated.View>
			<EaseView
				initialAnimate={{ translateY: -contentBottom }}
				animate={{ translateY: -contentBottom }}
				transition={
					reduceMotion
						? { type: 'none' }
						: { type: 'timing', duration: 240, easing: 'easeOut' }
				}
				pointerEvents={active || !isVisible ? 'none' : 'box-none'}
				aria-hidden={active || !isVisible}
				style={[
					styles.nowPlayingBarContainer,
					{ paddingLeft: insets.left + railWidth, paddingRight: insets.right },
				]}
			>
				{isVisible && (
					<GestureDetector gesture={combinedGesture}>
						<View
							style={[
								playerStyle,
								{
									width:
										windowWidth -
										insets.left -
										insets.right -
										railWidth -
										(nowPlayingBarStyle === 'bottom' ? 0 : 40),
								},
							]}
							testID='now-playing-bar'
						>
							<Animated.View
								style={[
									StyleSheet.absoluteFill,
									floating ? styles.floatSurface : styles.bottomSurface,
									{
										borderColor: colors.outlineVariant,
										borderWidth: pureWhiteBackground
											? StyleSheet.hairlineWidth
											: 0,
									},
									surface,
								]}
							/>
							<View
								style={[
									styles.nowPlayingBarContent,
									Platform.OS === 'ios' &&
										styles.nowPlayingBarContentAboveProgress,
								]}
							>
								{/* 触摸由外层手势处理（点按、上滑打开播放器，左右滑切歌）；这一层只给
							    遥控器 / 键盘一个可以聚焦、按确认键打开播放器的位置。 */}
								<Pressable
									style={styles.nowPlayingBarOpener}
									pointerEvents={Platform.isTV ? 'auto' : 'none'}
									testID='now-playing-open-player'
									onPress={() => {
										openPlayer()
										settlePlayer(progress, closing, true)
									}}
									accessibilityRole='button'
									accessibilityLabel='打开播放器'
								>
									<View style={{ width: 48, height: 48 }}>
										<Animated.View
											style={[
												{
													position: 'absolute',
													top: (48 - artworkSize) / 2,
													left: (48 - artworkSize) / 2,
													width: artworkSize,
													height: artworkSize,
													overflow: 'hidden',
													borderColor: colors.primary,
												},
												imageStyle,
											]}
										>
											<Image
												source={coverRef}
												style={[
													StyleSheet.absoluteFill,
													Platform.OS === 'ios' && {
														backgroundColor: colors.surfaceVariant,
													},
												]}
												recyclingKey={currentTrack.uniqueKey}
												cachePolicy={'memory-disk'}
											/>
										</Animated.View>
									</View>

									<Animated.View
										style={[
											textStyle,
											styles.nowPlayingBarTextContainer,
											{ position: 'relative' },
										]}
									>
										{/* Normal state: displayed inline so the parent has height */}
										<Animated.View
											style={[
												normalOpacity,
												{ flex: 1, justifyContent: 'center' },
											]}
											pointerEvents='none'
										>
											<Animated.View
												style={[{ transformOrigin: 'left top' }, miniTitle]}
											>
												<Text
													variant='titleSmall'
													numberOfLines={1}
													style={{ color: colors.onSurface }}
												>
													{currentTrack.title ?? '未知曲目'}
												</Text>
												<Text
													variant='bodySmall'
													numberOfLines={1}
													style={{ color: colors.onSurfaceVariant }}
												>
													{currentTrack.artist?.name ?? '未知'}
												</Text>
											</Animated.View>
										</Animated.View>
										{/* Prev/next indicators: absolutely positioned on top */}
										<Animated.View
											style={[
												prevIndicatorOpacity,
												StyleSheet.absoluteFill,
												{ justifyContent: 'center' },
											]}
											pointerEvents='none'
										>
											<Text
												variant='titleSmall'
												numberOfLines={1}
												style={{ color: colors.onSurface, fontWeight: 'bold' }}
											>
												上一首
											</Text>
											<Text
												variant='bodySmall'
												numberOfLines={1}
												style={{ color: colors.onSurfaceVariant }}
											>
												{prevTrack?.title ?? ''}
											</Text>
										</Animated.View>

										<Animated.View
											style={[
												nextIndicatorOpacity,
												StyleSheet.absoluteFill,
												{ justifyContent: 'center' },
											]}
											pointerEvents='none'
										>
											<Text
												variant='titleSmall'
												numberOfLines={1}
												style={{ color: colors.onSurface, fontWeight: 'bold' }}
											>
												下一首
											</Text>
											<Text
												variant='bodySmall'
												numberOfLines={1}
												style={{ color: colors.onSurfaceVariant }}
											>
												{nextTrack?.title ?? ''}
											</Text>
										</Animated.View>
									</Animated.View>
								</Pressable>

								<Animated.View style={[styles.nowPlayingBarControls, miniFade]}>
									<Touchable
										testID='now-playing-play-pause'
										style={styles.nowPlayingBarControlButton}
										onPress={() => playPause(isPlaying)}
									>
										{isBuffering ? (
											<ActivityIndicator size='small' />
										) : (
											<Icon
												source={finalPlayingIndicator}
												size={24}
												color={colors.onSurface}
											/>
										)}
									</Touchable>

									<Touchable
										testID='now-playing-open-queue'
										style={styles.nowPlayingBarControlButton}
										onPress={() => usePlayerQueueSheetStore.getState().open()}
									>
										<Icon
											source='format-list-bulleted'
											size={20}
											color={colors.onSurface}
										/>
									</Touchable>
								</Animated.View>
							</View>
							<Animated.View
								style={[
									miniFade,
									styles.nowPlayingBarProgressContainer,
									nowPlayingBarStyle === 'bottom'
										? { left: 0, right: 0, bottom: 0 }
										: { width: '88%', left: 26, right: 0 },
								]}
							>
								<ProgressBar />
							</Animated.View>
						</View>
					</GestureDetector>
				)}
			</EaseView>
		</>
	)
})

const styles = StyleSheet.create({
	progressBarContainer: {
		width: '100%',
	},
	progressBarTrack: {
		height: 2,
		overflow: 'hidden',
		position: 'relative',
	},
	progressBarIndicator: {
		height: 2,
		position: 'absolute',
		left: 0,
		top: 0,
		bottom: 0,
		right: 0,
	},
	nowPlayingBarContainer: {
		position: 'absolute',
		left: 0,
		right: 0,
		bottom: 0,
		alignItems: 'center',
	},
	nowPlayingBarBottom: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		borderTopLeftRadius: 24,
		borderTopRightRadius: 24,
		paddingHorizontal: 20,
		position: 'relative',
		height: NOW_PLAYING_BAR_HEIGHT.bottom,
	},
	nowPlayingBarFloat: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		borderRadius: 24,
		marginHorizontal: 20,
		position: 'relative',
		height: NOW_PLAYING_BAR_HEIGHT.float,
	},
	bottomSurface: {
		borderTopLeftRadius: 24,
		borderTopRightRadius: 24,
		boxShadow: '0 -3px 10px rgba(0, 0, 0, 0.28)',
	},
	floatSurface: {
		borderRadius: 24,
		shadowColor: '#000',
		shadowOffset: {
			width: 0,
			height: 3,
		},
		shadowOpacity: 0.29,
		shadowRadius: 4.65,
		elevation: 7,
	},
	nowPlayingBarContent: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	// iOS 上封面的 zIndex 只在自己的父视图内生效，整块内容要提到进度条之上。
	nowPlayingBarContentAboveProgress: {
		zIndex: 2,
	},
	nowPlayingBarOpener: {
		flex: 1,
		flexDirection: 'row',
		alignItems: 'center',
	},
	nowPlayingBarTextContainer: {
		marginLeft: 12,
		flex: 1,
		justifyContent: 'center',
		marginRight: 8,
	},
	nowPlayingBarControls: {
		flexDirection: 'row',
		alignItems: 'center',
		marginRight: 4,
	},
	nowPlayingBarControlButton: {
		borderRadius: 99999,
		padding: 10,
	},
	nowPlayingBarProgressContainer: {
		alignSelf: 'center',
		position: 'absolute',
		bottom: 0,
		zIndex: 1,
	},
})

export default PlayerContainer
