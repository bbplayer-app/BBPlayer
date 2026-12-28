import type { ExtractedPalette } from '@bbplayer/image-theme-colors'
import ImageThemeColors from '@bbplayer/image-theme-colors'
import { Orpheus, useIsPlaying } from '@bbplayer/orpheus'
import { Computed, useObserveEffect } from '@legendapp/state/react'
import { Image, useImage } from 'expo-image'
import { NavigationBar } from 'expo-navigation-bar'
import { router, useFocusEffect, useIsFocused } from 'expo-router'
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import {
	AppState,
	Platform,
	StatusBar,
	StyleSheet,
	useColorScheme,
	useWindowDimensions,
	View,
} from 'react-native'
import PagerView from 'react-native-pager-view'
import { useTheme } from 'react-native-paper'
import Animated, {
	clamp,
	cancelAnimation,
	createAnimatedComponent,
	Easing,
	useAnimatedReaction,
	useAnimatedStyle,
	useDerivedValue,
	useEvent,
	useHandler,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Canvas, LinearGradient, Rect, vec } from 'react-native-skia'
import { scheduleOnRN } from 'react-native-worklets'

import {
	SectionErrorBoundary,
	SilentErrorBoundary,
} from '@/components/error-boundary'
import Lyrics from '@/features/player/components/lyrics/PlayerLyrics'
import { PodcastSubtitles } from '@/features/player/components/lyrics/PodcastSubtitles'
import { PlayerChaptersSheet } from '@/features/player/components/main/PlayerChaptersSheet'
import {
	PlayerCommentsCovered,
	PlayerCommentsPane,
} from '@/features/player/components/main/PlayerCommentsPane'
import { PlayerHeader } from '@/features/player/components/main/PlayerHeader'
import PlayerMainTab from '@/features/player/components/main/PlayerMainTab'
import { PlayerFunctionalMenu } from '@/features/player/components/menu/PlayerFunctionalMenu'
import { FluidBackground } from '@/features/player/components/visuals/FluidBackground'
import { useAutoHideControls } from '@/features/player/hooks/useAutoHideControls'
import {
	PlayerDragArea,
	usePlayerExpansion,
	settlePlayer,
} from '@/features/player/PlayerExpansion'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import useAppStore from '@/hooks/stores/useAppStore'
import { usePlayerChaptersSheetStore } from '@/hooks/stores/usePlayerChaptersSheetStore'
import { usePlayerCommentsPaneStore } from '@/hooks/stores/usePlayerCommentsPaneStore'
import { usePlayerFunctionalMenuStore } from '@/hooks/stores/usePlayerFunctionalMenuStore'
import { usePlayerQueueSheetStore } from '@/hooks/stores/usePlayerQueueSheetStore'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { ProjectScope } from '@/types/core/scope'
import { resolveBilibiliImageUrl, resolveTrackCover } from '@/utils/imageUrl'
import log, { reportErrorToSentry } from '@/utils/log'

const AnimatedPagerView = createAnimatedComponent(PagerView)

interface PageScrollEvent {
	offset: number
	position: number
}

function usePageScrollHandler(
	handlers: {
		onPageScroll: (e: PageScrollEvent, context: Record<string, unknown>) => void
	},
	dependencies?: unknown[],
) {
	const { context, doDependenciesDiffer } = useHandler(handlers, dependencies)
	const subscribeForEvents = ['onPageScroll']

	return useEvent(
		(event) => {
			'worklet'
			const { onPageScroll } = handlers

			if (onPageScroll && event.eventName.endsWith('onPageScroll')) {
				onPageScroll(event as unknown as PageScrollEvent, context)
			}
		},
		subscribeForEvents,
		doDependenciesDiffer,
	)
}

const logger = log.extend('App.Player')

const NOOP = () => {}
const GRADIENT_START = vec(0, 0)

// 只有这个容器订阅菜单可见性：菜单开关只重渲染容器自身，children 引用不变，播放器内容不会跟着重渲染。
const PlayerContentContainer = memo(function PlayerContentContainer({
	children,
}: {
	children: ReactNode
}) {
	const menuVisible = usePlayerFunctionalMenuStore((state) => state.isVisible)

	return (
		<View
			// pointerEvents 为 auto 时这个 View 只参与布局，会被 Fabric 拍平；切到 none 后又要建出原生 View，
			// 子树随之重新挂到新父 View 上，频谱的 Skia 画布和原生歌词视图会因此重建（闪一下、重新定位）。
			// 固定不拍平，打开/关闭菜单只改属性，不动层级
			collapsable={false}
			style={[
				styles.innerContainer,
				{ pointerEvents: menuVisible ? 'none' : 'auto' },
			]}
		>
			{children}
		</View>
	)
})

const PALETTE_CACHE_LIMIT = 8

/** 调色板预取只取 CDN 缩略图，避免后台解码整张封面 */
const PALETTE_PREFETCH_SIZE = 128
const paletteCache = new Map<string, ExtractedPalette>()

function readCachedPalette(key: string) {
	if (!key) return undefined

	const cached = paletteCache.get(key)

	if (!cached) return undefined

	// 重新插入，维持 LRU 顺序。
	paletteCache.delete(key)
	paletteCache.set(key, cached)

	return cached
}

function writeCachedPalette(key: string, palette: ExtractedPalette) {
	if (!key) return

	paletteCache.delete(key)
	paletteCache.set(key, palette)

	const oldest = paletteCache.keys().next()

	if (paletteCache.size > PALETTE_CACHE_LIMIT && !oldest.done) {
		paletteCache.delete(oldest.value)
	}
}

const palettePrefetches = new Map<string, Promise<void>>()

function prefetchTrackPalette(coverUrl: string | null | undefined) {
	if (!coverUrl) return

	// 缓存键与播放页展示封面的 URL 保持一致，实际加载则走缩略图。
	const cacheKey = resolveBilibiliImageUrl(coverUrl)

	if (!cacheKey || readCachedPalette(cacheKey)) return

	const pending = palettePrefetches.get(cacheKey)

	if (pending) return pending

	const task = (async () => {
		try {
			const thumbnailUrl = resolveBilibiliImageUrl(
				coverUrl,
				PALETTE_PREFETCH_SIZE,
			)

			const imageRef = await Image.loadAsync(thumbnailUrl ?? coverUrl)
			const result = await ImageThemeColors.extractThemeColorAsync(imageRef)

			if (result) writeCachedPalette(cacheKey, result)
		} catch (e) {
			logger.warning('player.theme.prefetch_failed', {}, e)
		} finally {
			palettePrefetches.delete(cacheKey)
		}
	})()

	palettePrefetches.set(cacheKey, task)

	return task
}

const unmountChaptersSheet = () =>
	usePlayerChaptersSheetStore.getState().unmount()

export default function PlayerPage() {
	const theme = useTheme()
	const colors = theme.colors
	const insets = useSafeAreaInsets()
	const pagerRef = useRef<PagerView>(null)
	const currentTrack = useCurrentTrack()
	const trackKey = currentTrack?.uniqueKey

	const chaptersSheetMounted = usePlayerChaptersSheetStore(
		(state) => state.isMounted,
	)

	const currentTrackCover = resolveBilibiliImageUrl(
		currentTrack
			? resolveTrackCover(currentTrack.uniqueKey, currentTrack.coverUrl)
			: null,
	)

	const {
		progress,
		origin,
		setOrigin,
		closing,
		contentRef,
		mounted,
		reveal,
		coverReady,
	} = usePlayerExpansion()

	const coverRef = useImage(currentTrackCover ?? '', {
		onError: () => coverReady.set(true),
	})

	const { width, height } = useWindowDimensions()
	const { isTwoPane } = useResponsiveLayout()
	const colorScheme = useColorScheme()

	const pureWhiteBackground = useAppStore(
		(state) => state.settings.pureWhiteBackground,
	)

	// 旧版 md3 / streamer 等存量值也回落到普通渐变。
	const isFluidBackground = useAppStore(
		(state) =>
			!state.settings.pureWhiteBackground &&
			state.settings.playerBackgroundStyle === 'fluid',
	)

	const isFocused = useIsFocused()
	const isPlaying = useIsPlaying()

	const [coverState, setCoverState] = useState<{
		url: string | null
		palette: ExtractedPalette | null
	}>({ url: null, palette: null })

	const palette = coverState.palette

	// 当前 ImageRef 对应的封面 URL。expo-image 在新图解码完成前会继续返回上一张图，
	// 只有 ref 真正替换后才能认为新 URL 的封面已就绪。
	const currentTrackCoverRef = useRef(currentTrackCover)

	useEffect(() => {
		currentTrackCoverRef.current = currentTrackCover
	}, [currentTrackCover])

	const [isForeground, setIsForeground] = useState(
		AppState.currentState === 'active',
	)

	const [isPreventingBack, setIsPreventingBack] = useState(true)

	const [index, setIndex] = useState(0)

	const bvid =
		currentTrack?.source === 'bilibili'
			? currentTrack.bilibiliMetadata.bvid
			: undefined

	// 宽屏右栏常驻歌词/字幕，评论面板只是临时覆盖在上面。
	const readerVisible = isFocused && isForeground && (isTwoPane || index === 1)
	const commentsOpen = usePlayerCommentsPaneStore((state) => state.isOpen)

	const keepLyricsScreenAwake = useAppStore(
		(state) => state.settings.keepLyricsScreenAwake,
	)

	const keepAwake =
		keepLyricsScreenAwake &&
		isPlaying &&
		readerVisible &&
		!(isTwoPane && commentsOpen)

	useEffect(() => {
		if (Platform.OS !== 'android') return
		void Orpheus.setDesktopLyricsSuppressed(readerVisible).catch((e) => {
			logger.error('lyrics.overlay.hide_failed', {}, e)
		})
	}, [readerVisible])

	useEffect(() => {
		return () => {
			if (Platform.OS !== 'android') return
			void Orpheus.setDesktopLyricsSuppressed(false).catch((e) => {
				logger.error('lyrics.overlay.restore_failed', {}, e)
			})
		}
	}, [])

	// 首次解码时继续显示播放条封面，避免短暂露出首字占位图。
	useEffect(() => {
		if (
			isFocused &&
			(coverRef || !currentTrackCover || pureWhiteBackground || index !== 0)
		) {
			coverReady.set(true)
		}
	}, [
		isFocused,
		coverRef,
		currentTrackCover,
		pureWhiteBackground,
		index,
		coverReady,
	])

	// 去 UP 主等页面时让出全局播放条；原路返回时恢复播放器的落点和已测量布局。
	const [entry] = useState(origin)
	const suspended = useRef(false)
	useFocusEffect(
		useCallback(() => {
			if (suspended.current) {
				suspended.current = false
				setOrigin(entry)
				progress.set(1)
				mounted.set(true)
			}

			return () => {
				suspended.current = true
				mounted.set(false)
				coverReady.set(false)
				progress.set(0)
				closing.set(false)
				setOrigin(null)
			}
		}, [entry, progress, closing, setOrigin, mounted, coverReady]),
	)

	useAnimatedReaction(
		() => isFocused && closing.value && progress.value === 0,
		(closed, previous) => {
			if (closed && !previous) scheduleOnRN(setIsPreventingBack, false)
		},
	)

	const dismissPlayer = useCallback(() => {
		if (origin) settlePlayer(progress, closing, false)
		else setIsPreventingBack(false)
	}, [origin, progress, closing])

	const sheet = useAnimatedStyle(() => {
		if (!origin) return {}
		const remaining = 1 - progress.value
		const top = height - origin.bottom - origin.height

		return {
			transform: [{ translateY: top * remaining }],
			borderRadius: 24 * remaining,
			marginLeft: origin.left * remaining,
			marginRight: origin.right * remaining,
			height: origin.height + (height - origin.height) * progress.value,
			opacity: progress.value > 0 ? 1 : 0,
		}
	})

	const body = useAnimatedStyle(() => ({
		opacity: origin
			? reveal.value * clamp((progress.value - 0.42) / 0.53, 0, 1)
			: 1,
		transform: [
			{ translateX: origin ? -origin.left * (1 - progress.value) : 0 },
		],
	}))

	useObserveEffect(() => {
		if (
			playbackContextStore$.ready.get() &&
			!playbackContextStore$.context.sessionId.get()
		) {
			void usePlayerChaptersSheetStore.getState().close()
			void usePlayerQueueSheetStore.getState().close()
			setIsPreventingBack(false)
		}
	})

	useObserveEffect(() => {
		if (playbackContextStore$.context.mode.get() !== 'podcast')
			void usePlayerChaptersSheetStore.getState().close()
	})

	useEffect(() => {
		if (isFocused && !isPreventingBack) {
			if (router.canGoBack()) router.back()
			else router.replace('/')
		}
	}, [isPreventingBack, isFocused])

	const handleDismiss = useCallback(() => {
		if (!isTwoPane && index === 1) {
			pagerRef.current?.setPage(0)

			return
		}

		dismissPlayer()
	}, [dismissPlayer, index, isTwoPane])

	useEffect(() => {
		const subscription = AppState.addEventListener('change', (nextAppState) => {
			setIsForeground(nextAppState === 'active')
		})

		return () => {
			subscription.remove()
		}
	}, [])

	const scrollX = useSharedValue(0)

	useObserveEffect(() => {
		if (playbackContextStore$.context.mode.get() === 'podcast') {
			pagerRef.current?.setPageWithoutAnimation(0)
			setIndex(0)
			scrollX.set(0)
		}
	})

	useEffect(() => {
		if (isTwoPane) {
			setIndex(0)
			scrollX.set(0)
		}
	}, [isTwoPane, scrollX])

	const autoHideLyricsControls = useAppStore(
		(state) => state.settings.autoHideLyricsControls,
	)

	const [lyricsCanAutoHide, setLyricsCanAutoHide] = useState(false)

	// 沉浸模式：歌词页一段时间无操作后隐藏底部控件、标题栏和系统栏
	const {
		hidden: immersive,
		wake: wakeImmersive,
		visibility: chromeVisibility,
	} = useAutoHideControls(
		autoHideLyricsControls &&
			lyricsCanAutoHide &&
			!isTwoPane &&
			index === 1 &&
			isFocused &&
			isForeground,
	)

	// 标题栏自然高度（取整，避免亚像素抖动反复触发渲染），沉浸时收起占位让歌词铺满
	const [headerHeight, setHeaderHeight] = useState(0)

	// 只有透明度做动画；占位的收起和恢复一次到位，配合歌词视图的补偿，当前行不会跳
	const headerAnimatedStyle = useAnimatedStyle(() => ({
		opacity: chromeVisibility.value,
	}))

	const jumpTo = useCallback(
		(key: string) => {
			if (isTwoPane) return
			const targetIndex = key === 'lyrics' ? 1 : 0
			pagerRef.current?.setPage(targetIndex)
		},
		[isTwoPane],
	)

	const jumpToMain = useCallback(() => {
		jumpTo('main')
	}, [jumpTo])

	const handleMorePress = useCallback(() => {
		usePlayerFunctionalMenuStore.getState().setVisible(true)
	}, [])

	useEffect(() => {
		return () => {
			usePlayerFunctionalMenuStore.getState().setVisible(false)
		}
	}, [])

	useEffect(() => {
		if (!trackKey || !isFocused || !isForeground || pureWhiteBackground) return

		let cancelled = false

		void Orpheus.getAdjacentTracks()
			.then(({ next }) => {
				if (cancelled || !next) return

				const nextCover = resolveTrackCover(next.id, next.artwork)

				void prefetchTrackPalette(nextCover)
			})
			.catch((e) => {
				if (cancelled) return
				logger.warning('player.theme.prefetch_adjacent_failed', {}, e)
			})

		return () => {
			cancelled = true
		}
	}, [trackKey, isFocused, isForeground, pureWhiteBackground])

	useEffect(() => {
		if (!coverRef) {
			setCoverState((prev) =>
				prev.url === null ? prev : { ...prev, url: null },
			)

			return
		}

		const nextUrl = currentTrackCoverRef.current ?? null

		if (!nextUrl) return

		const cached = readCachedPalette(nextUrl)

		if (cached) {
			setCoverState((prev) =>
				prev.url === nextUrl && prev.palette === cached
					? prev
					: { url: nextUrl, palette: cached },
			)

			return
		}

		if (!isForeground || pureWhiteBackground) {
			setCoverState((prev) =>
				prev.url === nextUrl ? prev : { ...prev, url: nextUrl },
			)

			return
		}

		let cancelled = false
		setCoverState((prev) =>
			prev.url === nextUrl ? prev : { ...prev, url: nextUrl },
		)

		// 加载新封面时保留当前配色；新结果到达后由对应背景做过渡。
		ImageThemeColors.extractThemeColorAsync(coverRef)
			.then((result) => {
				if (cancelled) return

				setCoverState((prev) => ({ ...prev, palette: result ?? null }))

				if (result) writeCachedPalette(nextUrl, result)
			})
			.catch((e) => {
				if (cancelled) return
				logger.error('player.theme.extract_failed', {}, e)
				reportErrorToSentry(e, '提取封面图片主题色失败', 'App.Player')
			})

		return () => {
			cancelled = true
		}
		// currentTrackCoverRef 是有意省略的：它变化时 ImageRef 仍指向上一张封面，
		// 若此时读取就会把上一首的提色结果缓存到新封面上。
		// oxlint-disable-next-line react-hooks/exhaustive-deps
	}, [coverRef, isForeground, pureWhiteBackground])

	const gradientMainColor = useSharedValue(colors.background)

	const gradientColors = useDerivedValue(() => [
		gradientMainColor.value,
		colors.background,
	])

	useEffect(() => {
		if (isFluidBackground || pureWhiteBackground) return

		const topColor =
			colorScheme === 'light'
				? (palette?.lightMuted?.hex ?? palette?.muted?.hex ?? colors.background)
				: (palette?.darkMuted?.hex ?? palette?.muted?.hex ?? colors.background)

		gradientMainColor.set(
			withTiming(topColor, {
				duration: isForeground && isFocused ? 400 : 0,
				easing: Easing.out(Easing.quad),
			}),
		)

		return () => cancelAnimation(gradientMainColor)
	}, [
		palette,
		colorScheme,
		colors.background,
		isFluidBackground,
		pureWhiteBackground,
		isForeground,
		isFocused,
		gradientMainColor,
	])

	const scrimColors = useMemo(() => {
		if (colorScheme !== 'light') {
			return ['rgba(0, 0, 0, 0.4)', 'rgba(0, 0, 0, 0)']
		} else {
			return ['rgba(255, 255, 255, 0.4)', 'rgba(255, 255, 255, 0)']
		}
	}, [colorScheme])

	// 这里拦截的是安卓的返回键。iOS 侧滑时 UIKit 已经先把页面移走，拦截的话页面会被加回来再关闭一次。
	usePreventRemove(isPreventingBack && Platform.OS === 'android', () => {
		if (usePlayerFunctionalMenuStore.getState().isVisible) {
			usePlayerFunctionalMenuStore.getState().setVisible(false)

			return
		}

		if (usePlayerChaptersSheetStore.getState().isOpen) {
			void usePlayerChaptersSheetStore.getState().close()

			return
		}

		if (usePlayerQueueSheetStore.getState().isOpen) {
			void usePlayerQueueSheetStore.getState().close()

			return
		}

		const comments = usePlayerCommentsPaneStore.getState()

		if (isTwoPane && comments.isOpen) {
			if (comments.replyId !== null) comments.closeReply()
			else comments.close()

			return
		}

		if (!isTwoPane && index === 1) {
			pagerRef.current?.setPage(0)

			return
		}

		handleDismiss()
	})

	// 隐藏状态栏后安全区顶部会变成 0，用状态栏高度兜底，避免整页内容上移跳动
	const topInset =
		Platform.OS === 'android'
			? Math.max(insets.top, StatusBar.currentHeight ?? 0)
			: insets.top

	const gradientEndVec = useMemo(() => vec(0, height), [height])
	const scrimEndVec = useMemo(() => vec(0, height * 0.5), [height])

	const pageScrollHandler = usePageScrollHandler({
		onPageScroll: (e) => {
			'worklet'
			scrollX.set(e.offset + e.position)
		},
	})

	return (
		<Animated.View
			style={[
				{
					overflow: 'hidden',
					backgroundColor: origin?.color ?? colors.background,
				},
				!origin && styles.fullScreen,
				sheet,
			]}
		>
			<Animated.View
				ref={contentRef}
				onLayout={() => mounted.set(true)}
				collapsable={false}
				style={[
					{
						width,
						height,
						backgroundColor: colors.background,
						paddingLeft: insets.left,
						paddingRight: insets.right,
					},
					body,
				]}
				// 触摸事件会冒泡上来，任何位置的触摸都能退出沉浸模式并重新计时
				onTouchStart={wakeImmersive}
				onTouchEnd={wakeImmersive}
			>
				{isFocused && immersive && (
					<>
						<StatusBar hidden />
						<NavigationBar hidden />
					</>
				)}
				<View style={styles.fullScreen}>
					{isFluidBackground && (
						<SilentErrorBoundary
							name='player.fluid_background'
							scope={ProjectScope.Player}
							resetKeys={[trackKey]}
						>
							<FluidBackground
								palette={palette}
								fallbackColor={colors.background}
								colorScheme={colorScheme === 'light' ? 'light' : 'dark'}
								paused={!isFocused || !isPlaying}
							/>
						</SilentErrorBoundary>
					)}
					{!pureWhiteBackground && (
						<Canvas
							style={StyleSheet.absoluteFill}
							pointerEvents='none'
						>
							{!isFluidBackground && (
								<Rect
									x={0}
									y={0}
									width={width}
									height={height}
								>
									<LinearGradient
										start={GRADIENT_START}
										end={gradientEndVec}
										colors={gradientColors}
									/>
								</Rect>
							)}
							<Rect
								x={0}
								y={0}
								width={width}
								height={height}
							>
								<LinearGradient
									start={GRADIENT_START}
									end={scrimEndVec}
									colors={scrimColors}
								/>
							</Rect>
						</Canvas>
					)}

					<View
						style={[styles.container, { paddingTop: immersive ? 0 : topInset }]}
					>
						<PlayerContentContainer>
							{/* 沉浸时淡出，并用负 margin 收起占位（不改高度，标题栏本身的布局不受影响） */}
							<Animated.View
								style={[
									headerAnimatedStyle,
									{
										marginBottom: immersive ? -headerHeight : 0,
										pointerEvents: immersive ? 'none' : 'auto',
									},
								]}
								onLayout={({ nativeEvent }) =>
									setHeaderHeight(Math.round(nativeEvent.layout.height))
								}
							>
								<PlayerDragArea enabled={index === 0}>
									<Computed>
										<PlayerHeader
											onMorePress={handleMorePress}
											onBack={handleDismiss}
											index={index}
											scrollX={scrollX}
										/>
									</Computed>
								</PlayerDragArea>
							</Animated.View>
							<Computed>
								{() => {
									const podcast =
										playbackContextStore$.context.mode.get() === 'podcast'

									const main = (
										<PlayerMainTab
											embedded={isTwoPane}
											jumpTo={jumpTo}
											imageRef={coverRef}
											onPresent={NOOP}
											palette={palette}
										/>
									)

									const reader = (
										<SectionErrorBoundary
											name={podcast ? 'player.subtitles' : 'player.lyrics'}
											scope={ProjectScope.Player}
											resetKeys={[trackKey]}
											title={podcast ? '字幕显示出错了' : '歌词显示出错了'}
										>
											{podcast ? (
												<PodcastSubtitles
													active={(isTwoPane || index === 1) && isFocused}
													embedded={isTwoPane}
												/>
											) : (
												<Lyrics
													keepAwake={keepAwake}
													currentIndex={isTwoPane ? 1 : index}
													embedded={isTwoPane}
													onPressBackground={isTwoPane ? undefined : jumpToMain}
													controlsHidden={immersive}
													controlsVisibility={chromeVisibility}
													onAutoHideAvailableChange={setLyricsCanAutoHide}
													immersiveTopExtent={topInset + headerHeight}
												/>
											)}
										</SectionErrorBoundary>
									)

									return isTwoPane ? (
										<View
											style={styles.widePlayer}
											testID='player-two-pane'
											collapsable={false}
										>
											<View style={styles.playbackPane}>{main}</View>
											<View
												style={[
													styles.readerPane,
													{ borderLeftColor: colors.outlineVariant },
												]}
											>
												<PlayerCommentsCovered>{reader}</PlayerCommentsCovered>
												<PlayerCommentsPane bvid={bvid} />
											</View>
										</View>
									) : (
										<AnimatedPagerView
											key={podcast ? 'podcast' : 'music'}
											ref={pagerRef}
											style={styles.tabView}
											initialPage={index}
											onPageScroll={pageScrollHandler}
											onPageSelected={(e) => setIndex(e.nativeEvent.position)}
										>
											<View
												key='main'
												style={styles.tabView}
											>
												{main}
											</View>
											<View
												key='lyrics'
												style={styles.tabView}
											>
												{reader}
											</View>
										</AnimatedPagerView>
									)
								}}
							</Computed>
						</PlayerContentContainer>

						{chaptersSheetMounted && (
							<SilentErrorBoundary
								name='player.chapters'
								scope={ProjectScope.Player}
								resetKeys={[trackKey]}
								// 首次渲染就失败时挂载 effect 不会执行，要在这里结束 open() 的挂载等待
								onError={unmountChaptersSheet}
							>
								<PlayerChaptersSheet />
							</SilentErrorBoundary>
						)}
						<PlayerFunctionalMenu />
					</View>
				</View>
			</Animated.View>
		</Animated.View>
	)
}

const styles = StyleSheet.create({
	fullScreen: {
		flex: 1,
	},
	container: {
		flex: 1,
	},
	innerContainer: {
		flex: 1,
	},
	widePlayer: {
		flex: 1,
		minHeight: 0,
		width: '100%',
		alignSelf: 'center',
		flexDirection: 'row',
		paddingBottom: 8,
	},
	playbackPane: { width: '42%', minHeight: 0 },
	readerPane: {
		flex: 1,
		minWidth: 0,
		borderLeftWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 24,
	},
	tabView: {
		flex: 1,
	},
})
