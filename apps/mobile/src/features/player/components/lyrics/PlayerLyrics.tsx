import {
	isNativeLyricsViewSupported,
	NativeLyricsView,
	type NativeLyricLine,
} from '@bbplayer/lyrics-view'
import type { LyricLine } from '@bbplayer/splash'
import MaskedView from '@react-native-masked-view/masked-view'
import { useKeepAwake } from 'expo-keep-awake'
import { LinearGradient } from 'expo-linear-gradient'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ScrollViewInstance } from 'react-native'
import {
	Pressable,
	ScrollView,
	StyleSheet,
	useWindowDimensions,
	View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import type { SharedValue } from 'react-native-reanimated'
import Animated, {
	useAnimatedScrollHandler,
	useAnimatedStyle,
	useSharedValue,
	useDerivedValue,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import useLyricSync from '@/features/player/hooks/useLyricSync'
import { playbackLyricLines } from '@/features/player/utils/lyricTimeline'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import useSmoothProgress from '@/hooks/player/useSmoothProgress'
import { lyricsQueryKeys, useSmartFetchLyrics } from '@/hooks/queries/lyrics'
import useAppStore from '@/hooks/stores/useAppStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { queryClient } from '@/lib/config/queryClient'
import lyricService from '@/lib/services/lyricService'
import type { PlaybackRange } from '@/types/core/media'
import type { LyricFileData } from '@/types/player/lyrics'
import { toastAndLogError } from '@/utils/error-handling'

import { ModernLyricLineItem, OldSchoolLyricLineItem } from './LyricLineItem'
import {
	LyricsControlOverlay,
	LYRICS_CONTROLS_OVERLAY_HEIGHT,
} from './LyricsControlOverlay'
import { LyricsOffsetControl } from './LyricsOffsetControl'

// Keep enough room for lyrics above the playback panel (all sizes are in dp).
const MIN_HEIGHT_WITH_CONTROLS = 520

// 与 packages/lyrics-view AppleLyrics.kt 的 ALIGN_POSITION 保持一致
const NATIVE_LYRICS_ALIGN_POSITION = 0.35

type DisplayLyricLine = LyricLine & { isPaddingItem?: boolean }

interface DisplayLyrics {
	// 末尾带一个占位行，解析失败或为空时为 null
	lines: DisplayLyricLine[] | null
	// 不含占位行，用于播放进度同步
	syncLines: LyricLine[]
}

function buildDisplayLyrics(
	lyrics: LyricFileData | undefined,
	range: PlaybackRange | null | undefined,
	offset: number,
): DisplayLyrics {
	if (!lyrics?.lrc) return { lines: [], syncLines: [] }

	let parsedLines

	try {
		parsedLines = playbackLyricLines(lyrics, range, offset)
	} catch (_e) {
		return { lines: null, syncLines: [] }
	}

	if (parsedLines.length === 0) return { lines: null, syncLines: [] }

	const lastLine = parsedLines.at(-1)

	const paddingTimestamp = (lastLine ? lastLine.startTime : 0) + Number.EPSILON

	const lines: DisplayLyricLine[] = [
		...parsedLines,
		{
			startTime: paddingTimestamp,
			endTime: paddingTimestamp,
			content: '',
			translations: [],
			isDynamic: false,
			spans: [],
			isPaddingItem: true,
		},
	]

	return { lines, syncLines: parsedLines }
}

function buildNativeLines(
	lines: LyricLine[],
	preferredLyricType: 'translation' | 'romaji',
	enableVerbatimLyrics: boolean,
): NativeLyricLine[] {
	return lines.map((line) => {
		const subText =
			preferredLyricType === 'romaji'
				? line.romaji || line.translation || line.translations?.[0]
				: line.translation || line.romaji || line.translations?.[0]

		return {
			startTime: line.startTime,
			endTime: line.endTime,
			content: line.content,
			subText,
			spans:
				enableVerbatimLyrics && line.isDynamic
					? line.spans.map((span) => ({
							text: span.text,
							startTime: span.startTime,
							endTime: span.endTime,
						}))
					: [],
		}
	})
}

function KeepLyricsAwake() {
	useKeepAwake(undefined, { suppressDeactivateWarnings: true })

	return null
}

const Lyrics = memo(function Lyrics({
	keepAwake,
	currentIndex,
	onPressBackground,
	embedded = false,
	controlsHidden = false,
	controlsVisibility,
	onAutoHideAvailableChange,
	immersiveTopExtent = 0,
}: {
	keepAwake: boolean
	currentIndex: number
	embedded?: boolean
	onPressBackground?: () => void
	// 沉浸模式由播放页统一控制（同时隐藏状态栏和标题栏）
	controlsHidden?: boolean
	controlsVisibility?: SharedValue<number>
	// 告诉播放页当前歌词页能否进入沉浸模式
	onAutoHideAvailableChange?: (available: boolean) => void
	// 沉浸时歌词页向上多出的高度（状态栏 + 标题栏）
	immersiveTopExtent?: number
}) {
	const dimensions = useWindowDimensions()
	const windowHeight = dimensions.height
	const insets = useSafeAreaInsets()
	const [pageHeight, setPageHeight] = useState(0)

	const showControls =
		!embedded && pageHeight - insets.bottom >= MIN_HEIGHT_WITH_CONTROLS

	const { colors, dark: isDarkTheme } = useTheme()

	const isFluidBackground = useAppStore(
		(state) =>
			!state.settings.pureWhiteBackground &&
			state.settings.playerBackgroundStyle === 'fluid',
	)

	const scrollViewRef = useRef<ScrollViewInstance>(null)
	const itemLayoutsRef = useRef<{ [index: number]: number }>({})

	const scrollToIndex = useCallback(
		(index: number, animated = true) => {
			const y = itemLayoutsRef.current[index]

			if (y !== undefined && scrollViewRef.current) {
				scrollViewRef.current.scrollTo({
					y: Math.max(0, y - windowHeight * 0.15),
					animated,
				})
			}
		},
		[windowHeight],
	)

	const [offsetMenuVisible, setOffsetMenuVisible] = useState(false)
	const track = useCurrentTrack()

	const enableOldSchoolStyleLyric = useAppStore(
		(state) => state.settings.enableOldSchoolStyleLyric,
	)

	const enableVerbatimLyrics = useAppStore(
		(state) => state.settings.enableVerbatimLyrics,
	)

	const useNativeLyrics = useAppStore(
		(state) =>
			isNativeLyricsViewSupported && state.settings.enableAppleStyleLyrics,
	)

	const { position: currentTime } = useSmoothProgress()

	useEffect(() => {
		itemLayoutsRef.current = {}
	}, [track?.uniqueKey])

	const {
		data: lyrics,
		isPending,
		isError,
		error,
	} = useSmartFetchLyrics(currentIndex === 1, track ?? undefined)

	const [preferredLyricType, setPreferredLyricType] = useState<
		'translation' | 'romaji'
	>('translation')

	const [tempOffset, setTempOffset] = useState(0)

	useEffect(() => {
		if (lyrics?.misc?.userOffset !== undefined) {
			setTempOffset(lyrics.misc.userOffset)
		} else {
			setTempOffset(0)
		}
	}, [lyrics?.misc?.userOffset])

	const range = track?.playbackRange
	const playbackOffset = range ? 0 : tempOffset
	const clipOffset = range ? tempOffset : 0
	const offsetSharedValue = useSharedValue(0)
	useEffect(() => {
		offsetSharedValue.set(playbackOffset)
	}, [playbackOffset, offsetSharedValue])

	const adjustedCurrentTime = useDerivedValue(() => {
		return currentTime.value - offsetSharedValue.value
	})

	const { lines: finalLyrics, syncLines } = useMemo(
		() => buildDisplayLyrics(lyrics, range, clipOffset),
		[lyrics, range, clipOffset],
	)

	const {
		currentLyricIndex,
		onUserScrollEnd,
		onUserScrollStart,
		handleJumpToLyric,
	} = useLyricSync(
		syncLines,
		scrollToIndex,
		-playbackOffset,
		currentIndex === 1 && !useNativeLyrics,
	)

	const nativeLines = useMemo(
		() =>
			useNativeLyrics
				? buildNativeLines(syncLines, preferredLyricType, enableVerbatimLyrics)
				: [],
		[useNativeLyrics, syncLines, preferredLyricType, enableVerbatimLyrics],
	)

	const scrollHandler = useAnimatedScrollHandler({
		onBeginDrag: () => {
			scheduleOnRN(onUserScrollStart)
		},
		onEndDrag: () => {
			scheduleOnRN(onUserScrollEnd)
		},
	})

	const handleChangeOffset = (delta: number) => {
		setTempOffset((prev) => prev + delta)
	}

	const handleCloseOffsetMenu = () => {
		setOffsetMenuVisible(false)

		if (!lyrics || !track) return

		requestAnimationFrame(async () => {
			const currentLyrics = lyrics

			const newLyrics = {
				...currentLyrics,
				misc: {
					...currentLyrics.misc,
					userOffset: tempOffset,
				},
			}

			queryClient.setQueryData(
				lyricsQueryKeys.smartFetchLyrics(track.uniqueKey),
				newLyrics,
			)

			const saveResult = await lyricService.saveLyricsToFile(
				newLyrics,
				track.uniqueKey,
			)

			if (saveResult.isErr()) {
				toastAndLogError('保存歌词偏移量失败', saveResult.error, 'Lyrics')
			}
		})
	}

	const handleEditLyrics = () => {
		if (!track || !lyrics) return
		useModalStore.getState().open('EditLyrics', {
			uniqueKey: track.uniqueKey,
			lyrics: lyrics,
		})
	}

	const handleOpenOffsetMenu = useCallback(() => {
		setOffsetMenuVisible(true)
	}, [])

	// 只有带完整播放控件的单页歌词才能沉浸；调整偏移量时不隐藏
	const canAutoHide = showControls && !offsetMenuVisible

	useEffect(() => {
		onAutoHideAvailableChange?.(canAutoHide)
	}, [canAutoHide, onAutoHideAvailableChange])

	useEffect(() => {
		return () => onAutoHideAvailableChange?.(false)
	}, [onAutoHideAvailableChange])

	const controlsAnimatedStyle = useAnimatedStyle(() => ({
		opacity: controlsVisibility ? controlsVisibility.value : 1,
	}))

	if (!track) return null

	if (isPending) {
		return (
			<View style={styles.pendingContainer}>
				<ActivityIndicator size={'large'} />
			</View>
		)
	}

	if (isError) {
		return (
			<ScrollView
				style={styles.errorScrollView}
				contentContainerStyle={styles.errorContentContainer}
			>
				<Text
					variant='bodyMedium'
					style={styles.errorText}
				>
					歌词加载失败：{error.message}
				</Text>
			</ScrollView>
		)
	}

	const renderLyrics = () => {
		if (lyrics.errorMessage || (range && !finalLyrics)) {
			return (
				<ScrollView
					style={styles.errorScrollView}
					contentContainerStyle={styles.errorContentContainer}
				>
					<Text
						variant='bodyMedium'
						style={styles.errorText}
					>
						{lyrics.errorMessage || '该片段暂无歌词'}
					</Text>
				</ScrollView>
			)
		}

		if (!lyrics.lrc || !finalLyrics) {
			return (
				<Animated.ScrollView
					contentContainerStyle={[
						styles.rawLyricsScrollViewContainer,
						{
							paddingTop: windowHeight * 0.05,
							paddingBottom: windowHeight * 0.5,
						},
					]}
					scrollEventThrottle={16}
					onScroll={scrollHandler}
				>
					<Text
						variant='bodyMedium'
						style={styles.rawLyricsText}
					>
						{lyrics ? '原始歌词：' : ''}
						{lyrics.lrc}
						{lyrics.tlyric ? `\n\n翻译歌词：${lyrics.tlyric}` : ''}
					</Text>
				</Animated.ScrollView>
			)
		}

		return (
			<Animated.ScrollView
				nestedScrollEnabled
				ref={scrollViewRef}
				contentContainerStyle={{
					justifyContent: 'center',
					pointerEvents: offsetMenuVisible ? 'none' : 'auto',
					paddingTop: windowHeight * 0.04,
				}}
				showsVerticalScrollIndicator={false}
				scrollEventThrottle={30}
				onScroll={scrollHandler}
			>
				{(finalLyrics as (LyricLine & { isPaddingItem?: boolean })[]).map(
					(item, index) => {
						if (item.isPaddingItem) {
							return (
								<Pressable
									key='padding_item'
									style={{ height: windowHeight / 2 }}
									onPress={onPressBackground}
								/>
							)
						}

						return (
							<View
								// oxlint-disable-next-line eslint/react/no-array-index-key -- lyrics might have duplicate start times, index is needed for uniqueness
								key={`${index}_${item.startTime}`}
								onLayout={(e) => {
									itemLayoutsRef.current[index] = e.nativeEvent.layout.y
								}}
							>
								{enableOldSchoolStyleLyric ? (
									<OldSchoolLyricLineItem
										item={item}
										currentHighlightIndex={currentLyricIndex}
										index={index}
										jumpToThisLyric={handleJumpToLyric}
										onPressBackground={onPressBackground}
										currentTime={adjustedCurrentTime}
										enableVerbatimLyrics={enableVerbatimLyrics}
										preferredLyricType={preferredLyricType}
									/>
								) : (
									<ModernLyricLineItem
										item={item}
										currentHighlightIndex={currentLyricIndex}
										index={index}
										jumpToThisLyric={handleJumpToLyric}
										onPressBackground={onPressBackground}
										currentTime={adjustedCurrentTime}
										enableVerbatimLyrics={enableVerbatimLyrics}
										preferredLyricType={preferredLyricType}
									/>
								)}
							</View>
						)
					},
				)}
			</Animated.ScrollView>
		)
	}

	// 沉浸时控件已隐藏，歌词不再给底部控件留位置，铺满整页
	const hasFluidControls = isFluidBackground && showControls && !controlsHidden

	// 原生歌词把当前行放在可视高度（视图高度 - bottomInset）的固定比例处。
	// 进入沉浸时歌词页顶部上移 immersiveTopExtent、底部不动，若不补偿当前行会跳一下。
	// 设显示时 bottomInset 为 b，要让当前行在屏幕上的位置不变，沉浸时需要
	// b - extent * (1 - ratio) / ratio。结果为负时只放大可视高度（原生会把渐隐位置限制在视图底部）
	const visibleBottomInset =
		isFluidBackground && showControls ? LYRICS_CONTROLS_OVERLAY_HEIGHT - 60 : 0

	const nativeBottomInset = controlsHidden
		? visibleBottomInset -
			(immersiveTopExtent * (1 - NATIVE_LYRICS_ALIGN_POSITION)) /
				NATIVE_LYRICS_ALIGN_POSITION
		: visibleBottomInset

	const renderNativeLyrics = () => (
		<NativeLyricsView
			style={{ flex: 1, pointerEvents: offsetMenuVisible ? 'none' : 'auto' }}
			lines={nativeLines}
			offset={playbackOffset}
			paused={currentIndex !== 1}
			color={isDarkTheme ? '#FFFFFF' : '#000000'}
			blendMode={isDarkTheme ? 'plus' : 'normal'}
			fadeTop={60}
			fadeBottom={60}
			bottomInset={nativeBottomInset}
			onLinePress={({ nativeEvent }) => {
				void handleJumpToLyric(nativeEvent.index)
			}}
			onBackgroundPress={onPressBackground}
		/>
	)

	const showNativeLyrics =
		useNativeLyrics && !lyrics.errorMessage && !!lyrics.lrc && !!finalLyrics

	return (
		<View
			style={styles.lyricsContainer}
			testID='player-lyrics-view'
			onLayout={({ nativeEvent }) => setPageHeight(nativeEvent.layout.height)}
		>
			{keepAwake && !lyrics.errorMessage && !!lyrics.lrc && <KeepLyricsAwake />}
			<View style={styles.lyricsContent}>
				{showNativeLyrics ? (
					renderNativeLyrics()
				) : (
					<MaskedView
						style={{ flex: 1 }}
						maskElement={
							<View
								style={{ flex: 1 }}
								pointerEvents='none'
							>
								<LinearGradient
									style={[styles.gradient]}
									start={{ x: 0, y: 0 }}
									end={{ x: 0, y: 1 }}
									colors={['transparent', colors.background]}
									locations={[0, 1]}
								/>

								<View
									style={{
										flex: 1,
										backgroundColor: colors.background,
									}}
								/>

								<LinearGradient
									style={[
										styles.gradient,
										hasFluidControls && {
											height: LYRICS_CONTROLS_OVERLAY_HEIGHT,
										},
									]}
									start={{ x: 0, y: 0 }}
									end={{ x: 0, y: 1 }}
									colors={[colors.background, 'transparent']}
									locations={[
										0,
										hasFluidControls ? 60 / LYRICS_CONTROLS_OVERLAY_HEIGHT : 1,
									]}
								/>
							</View>
						}
					>
						{renderLyrics()}
					</MaskedView>
				)}
			</View>

			{/* 播放器控件覆盖层 */}
			{(showControls || embedded) && (
				<Animated.View
					style={[
						StyleSheet.absoluteFill,
						controlsAnimatedStyle,
						{ pointerEvents: controlsHidden ? 'none' : 'box-none' },
					]}
				>
					<LyricsControlOverlay
						playbackControls={!embedded}
						offsetMenuVisible={offsetMenuVisible}
						showTranslationToggle={!!lyrics?.tlyric && !!lyrics?.romalrc}
						translationType={preferredLyricType}
						onToggleTranslation={() =>
							setPreferredLyricType((prev) =>
								prev === 'translation' ? 'romaji' : 'translation',
							)
						}
						onEditLyrics={handleEditLyrics}
						onOpenOffsetMenu={handleOpenOffsetMenu}
					/>
				</Animated.View>
			)}

			{/* 控件隐藏时接住原控件区域的点击，只用来唤出控件，避免误触到下面的歌词行 */}
			{controlsHidden && (
				<View
					style={styles.hiddenControlsTouchCatcher}
					onStartShouldSetResponder={() => true}
				/>
			)}

			{/* 歌词偏移量调整面板 */}
			<LyricsOffsetControl
				visible={offsetMenuVisible}
				offset={tempOffset}
				onChangeOffset={handleChangeOffset}
				onClose={handleCloseOffsetMenu}
			/>
		</View>
	)
})

const styles = StyleSheet.create({
	pendingContainer: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
	},
	errorScrollView: {
		flex: 1,
		marginHorizontal: 30,
	},
	errorContentContainer: {
		justifyContent: 'center',
		alignItems: 'center',
		marginTop: 40, // 不被渐变 mask 遮挡到
	},
	errorText: {
		textAlign: 'center',
	},
	rawLyricsScrollViewContainer: {
		justifyContent: 'center',
		alignItems: 'center',
	},
	rawLyricsText: {
		textAlign: 'center',
	},
	lyricsContainer: {
		flex: 1,
	},
	lyricsContent: {
		flex: 1,
		flexDirection: 'column',
	},
	gradient: {
		height: 60,
	},
	hiddenControlsTouchCatcher: {
		position: 'absolute',
		bottom: 0,
		left: 0,
		right: 0,
		height: LYRICS_CONTROLS_OVERLAY_HEIGHT,
	},
})

Lyrics.displayName = 'Lyrics'

export default Lyrics
