import type { ExtractedPalette } from '@bbplayer/image-theme-colors'
import type { TransitionInfo, TransitionPlan } from '@bbplayer/orpheus'
import { useProgress, useTransitionInfo } from '@bbplayer/orpheus'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
	Modal,
	Pressable,
	StyleSheet,
	View,
	useWindowDimensions,
} from 'react-native'
import type { ViewInstance } from 'react-native'
import { Icon, Text, useTheme } from 'react-native-paper'
import Animated, {
	cancelAnimation,
	Easing,
	Extrapolation,
	interpolate,
	useAnimatedStyle,
	useReducedMotion,
	useSharedValue,
	withRepeat,
	withSpring,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'

import { getTransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import { TransitionPanel } from '@/features/player/components/main/TransitionPanel'
import {
	formatCountdown,
	TRANSITION_MODE_LABELS,
} from '@/features/player/utils/transition'
import * as Haptics from '@/utils/haptics'

/** 过渡结束后指示器再停留多久 */
const DONE_LINGER_MS = 1200

/** 详情还开着时，过渡结束后多久自动收起 */
const DONE_AUTO_COLLAPSE_MS = 2400

const CARD_MAX_WIDTH = 420
const CARD_HEIGHT = 418
const DEBUG_CARD_HEIGHT = 520
const CARD_PADDING = 18
const CARD_RADIUS = 28

/** 展开后卡片和胶囊之间留出的距离 */
const CARD_GAP = 10

interface Anchor {
	x: number
	y: number
	width: number
	height: number
}

function phaseSubtitle(info: TransitionInfo) {
	switch (info.phase) {
		case 'planned':
			return '结尾前 60 秒内可以调整'
		case 'armed':
			return '已经准备好，马上开始'
		case 'mixing':
			return '两首正在重叠'
		case 'done':
			return '这次过渡已完成'
		case 'skipped':
			return '这次不过渡'
		default:
			return ''
	}
}

function IndicatorDot({ active, color }: { active: boolean; color: string }) {
	const pulse = useSharedValue(0)

	useEffect(() => {
		if (active) {
			pulse.set(
				withRepeat(
					withTiming(1, {
						duration: 900,
						easing: Easing.inOut(Easing.quad),
					}),
					-1,
					true,
				),
			)
		} else {
			pulse.set(withTiming(0, { duration: 180 }))
		}

		return () => cancelAnimation(pulse)
	}, [active, pulse])

	const style = useAnimatedStyle(() => ({
		opacity: 0.55 + pulse.value * 0.45,
		transform: [{ scale: 1 + pulse.value * 0.25 }],
	}))

	return (
		<Animated.View style={[styles.dot, { backgroundColor: color }, style]} />
	)
}

/** 只在 planned 阶段挂载，避免整个胶囊跟着进度反复渲染 */
function ChipCountdown({ plan }: { plan: TransitionPlan }) {
	const { position } = useProgress()

	if (position <= 0) return null

	return (
		<Text
			variant='labelMedium'
			style={styles.countdown}
		>
			{formatCountdown(plan.cutMs - position * 1000)} 后
		</Text>
	)
}

function ChipText({ info }: { info: TransitionInfo }) {
	const { colors } = useTheme()
	const plan = info.plan
	const name = plan ? TRANSITION_MODE_LABELS[plan.mode] : '过渡'
	const style = { color: colors.onSurfaceVariant }

	if (info.phase === 'planned' && plan) {
		return (
			<>
				<Text
					variant='labelMedium'
					style={style}
				>
					{name}
				</Text>
				<Text
					variant='labelMedium'
					style={[style, styles.separator]}
				>
					·
				</Text>
				<ChipCountdown plan={plan} />
			</>
		)
	}

	const label = (() => {
		if (info.phase === 'armed') return `${name} · 准备中`

		if (info.phase === 'mixing') return `${name}中`

		if (info.phase === 'done') return `${name}完成`

		return name
	})()

	return (
		<Text
			variant='labelMedium'
			style={style}
		>
			{label}
		</Text>
	)
}

/** 详情标题下的倒计时，同样只在 planned 阶段订阅进度 */
function PanelSubtitle({
	info,
	mutedColor,
}: {
	info: TransitionInfo
	mutedColor: string
}) {
	if (info.phase === 'planned' && info.plan) {
		return (
			<PanelCountdown
				plan={info.plan}
				mutedColor={mutedColor}
			/>
		)
	}

	return (
		<Text
			variant='labelSmall'
			style={{ color: mutedColor }}
		>
			{phaseSubtitle(info)}
		</Text>
	)
}

function PanelCountdown({
	plan,
	mutedColor,
}: {
	plan: TransitionPlan
	mutedColor: string
}) {
	const { position } = useProgress()

	const text =
		position > 0
			? `${formatCountdown(plan.cutMs - position * 1000)} 后开始`
			: '即将开始'

	return (
		<Text
			variant='labelSmall'
			style={[styles.tabular, { color: mutedColor }]}
		>
			{text}
		</Text>
	)
}

/**
 * 播放控件上方的过渡胶囊：距结尾 60 秒出现，点开从胶囊位置弹性展开成详情卡，
 * 不再用 bottom sheet。长按标题或点右上角切换详细分析。
 */
export function TransitionIndicator({
	palette,
}: {
	palette?: ExtractedPalette | null
}) {
	const info = useTransitionInfo()
	const { colors } = useTheme()
	const insets = useSafeAreaInsets()
	const { width: windowWidth, height: windowHeight } = useWindowDimensions()
	const reduceMotion = useReducedMotion()
	const deck = useMemo(() => getTransitionDeckColors(palette), [palette])

	const chipRef = useRef<ViewInstance>(null)
	const [anchor, setAnchor] = useState<Anchor | null>(null)
	const [open, setOpen] = useState(false)
	const [laidOut, setLaidOut] = useState(false)
	const [shown, setShown] = useState(false)
	const [debug, setDebug] = useState(false)
	const [doneExpired, setDoneExpired] = useState(false)
	const [panelInfo, setPanelInfo] = useState<TransitionInfo>(info)

	const [panelContentHeight, setPanelContentHeight] = useState<number | null>(
		null,
	)

	const [headerHeight, setHeaderHeight] = useState(46)
	const progress = useSharedValue(0)

	useEffect(() => {
		setDoneExpired(false)

		if (info.phase !== 'done') return
		const timer = setTimeout(() => setDoneExpired(true), DONE_LINGER_MS)

		return () => clearTimeout(timer)
	}, [info])

	useEffect(() => {
		if (!open || info.phase === 'idle') return

		setPanelInfo(info)
	}, [info, open])

	useEffect(() => {
		if (!open || !laidOut || !shown) return

		// Modal 窗口从 onShow 到真正画出来还有几帧；等卡片完成布局、内容挂载后再启动，
		// 否则弹簧会在看不见的时候跑完，第一帧直接是接近满尺寸的空白卡。
		const timer = setTimeout(() => {
			progress.set(
				reduceMotion
					? withTiming(1, { duration: 160 })
					: withSpring(1, {
							damping: 19,
							stiffness: 200,
							mass: 0.9,
						}),
			)
		}, 40)

		return () => clearTimeout(timer)
	}, [open, laidOut, shown, progress, reduceMotion])

	const close = useCallback(() => {
		if (!open) return

		progress.set(
			withTiming(
				0,
				{
					duration: reduceMotion ? 100 : 200,
					easing: Easing.in(Easing.cubic),
				},
				(finished) => {
					if (!finished) return

					scheduleOnRN(setOpen, false)
					scheduleOnRN(setLaidOut, false)
					scheduleOnRN(setShown, false)
				},
			),
		)
	}, [open, progress, reduceMotion])

	// 过渡被取消或完成（且不在看详细分析）时自动收起，避免卡片一直挡着播放器
	useEffect(() => {
		if (!open) return

		if (info.phase === 'idle' || info.phase === 'skipped') {
			close()

			return
		}

		if (info.phase === 'done' && !debug) {
			const timer = setTimeout(close, DONE_AUTO_COLLAPSE_MS)

			return () => clearTimeout(timer)
		}
	}, [info.phase, open, debug, close])

	const openPanel = () => {
		chipRef.current?.measureInWindow((x, y, width, height) => {
			if (width <= 0 || height <= 0) return

			progress.set(0)
			setAnchor({ x, y, width, height })
			setPanelInfo(info)
			setDebug(false)
			setPanelContentHeight(null)
			setLaidOut(false)
			setShown(false)
			setOpen(true)
		})
		void Haptics.performHaptics(Haptics.AndroidHaptics.Context_Click)
	}

	const toggleDebug = () => {
		setDebug((value) => !value)
		void Haptics.performHaptics(Haptics.AndroidHaptics.Context_Click)
	}

	const chipVisible =
		!!info.plan &&
		(info.phase === 'planned' ||
			info.phase === 'armed' ||
			info.phase === 'mixing' ||
			(info.phase === 'done' && !doneExpired))

	const cardWidth = Math.min(CARD_MAX_WIDTH, windowWidth - 32)
	const contentWidth = cardWidth - CARD_PADDING * 2
	const chipCenterX = anchor ? anchor.x + anchor.width / 2 : windowWidth / 2
	const chipTop = anchor ? anchor.y : windowHeight / 2

	// 卡片放在胶囊上方，不盖住胶囊本身
	const maxCardHeight = Math.max(
		280,
		Math.min(
			windowHeight - insets.top - insets.bottom - 24,
			chipTop - CARD_GAP - (insets.top + 8),
		),
	)

	// 面板内容测量出来之前先用估算值，测量后按实际内容收放
	const preferredCardHeight =
		panelContentHeight !== null
			? CARD_PADDING * 2 + headerHeight + 10 + panelContentHeight
			: debug
				? DEBUG_CARD_HEIGHT
				: CARD_HEIGHT

	const cardHeight = Math.min(preferredCardHeight, maxCardHeight)

	const left = Math.min(
		Math.max(16, chipCenterX - cardWidth / 2),
		Math.max(16, windowWidth - cardWidth - 16),
	)

	const top = Math.max(
		insets.top + 8,
		Math.min(
			chipTop - cardHeight - CARD_GAP,
			windowHeight - insets.bottom - cardHeight - 8,
		),
	)

	// Reanimated 在 Modal 第一帧可能还没把动画样式挂上；先用同样的收起形状兜底，
	// 免得先闪一整块面板再开始动画。
	const initialCardStyle = anchor
		? {
				opacity: 0,
				borderRadius: anchor.height / 2,
				transform: [
					{
						translateX: anchor.x + anchor.width / 2 - (left + cardWidth / 2),
					},
					{
						translateY: anchor.y + anchor.height / 2 - (top + cardHeight / 2),
					},
					{ scaleX: anchor.width / cardWidth },
					{ scaleY: anchor.height / cardHeight },
				],
			}
		: { opacity: 0 }

	const cardStyle = useAnimatedStyle(() => {
		if (!anchor) {
			return {
				borderRadius: CARD_RADIUS,
				transform: [
					{ translateX: 0 },
					{ translateY: 0 },
					{ scaleX: 1 },
					{ scaleY: 1 },
				],
			}
		}

		const p = progress.value
		const startScaleX = Math.max(0.01, anchor.width / cardWidth)
		const startScaleY = Math.max(0.01, anchor.height / cardHeight)
		const dx = anchor.x + anchor.width / 2 - (left + cardWidth / 2)
		const dy = anchor.y + anchor.height / 2 - (top + cardHeight / 2)

		return {
			opacity: interpolate(p, [0, 0.06, 0.2], [0, 1, 1], Extrapolation.CLAMP),
			borderRadius: interpolate(p, [0, 1], [anchor.height / 2, CARD_RADIUS]),
			transform: [
				{ translateX: dx * (1 - p) },
				{ translateY: dy * (1 - p) },
				{ scaleX: interpolate(p, [0, 1], [startScaleX, 1]) },
				{ scaleY: interpolate(p, [0, 1], [startScaleY, 1]) },
			],
		}
	}, [anchor, cardWidth, cardHeight, left, top])

	const contentStyle = useAnimatedStyle(() => ({
		opacity: interpolate(
			progress.value,
			[0, 0.08, 0.3],
			[0, 0, 1],
			Extrapolation.CLAMP,
		),
	}))

	const backdropStyle = useAnimatedStyle(() => ({
		opacity: interpolate(
			progress.value,
			[0, 1],
			[0, 0.34],
			Extrapolation.CLAMP,
		),
	}))

	const title = panelInfo.plan
		? TRANSITION_MODE_LABELS[panelInfo.plan.mode]
		: '过渡'

	return (
		<>
			{chipVisible && (
				<View>
					<Pressable
						ref={chipRef}
						onPress={openPanel}
						accessibilityRole='button'
						accessibilityLabel='查看过渡详情'
						testID='player-transition-chip'
						hitSlop={8}
					>
						<View
							style={[
								styles.chip,
								{
									backgroundColor: colors.elevation.level2,
									borderColor: colors.outlineVariant,
								},
							]}
						>
							<IndicatorDot
								active={info.phase === 'armed' || info.phase === 'mixing'}
								color={deck.outgoing}
							/>
							<ChipText info={info} />
							<Icon
								source='chevron-up'
								size={14}
								color={colors.onSurfaceVariant}
							/>
						</View>
					</Pressable>
				</View>
			)}
			<Modal
				visible={open}
				transparent
				statusBarTranslucent
				navigationBarTranslucent
				animationType='none'
				hardwareAccelerated
				onRequestClose={close}
				onShow={() => setShown(true)}
				onDismiss={() => {
					progress.set(0)
					setOpen(false)
					setPanelContentHeight(null)
					setLaidOut(false)
					setShown(false)
				}}
			>
				<View style={styles.overlay}>
					<Pressable
						style={StyleSheet.absoluteFill}
						onPress={close}
						accessibilityRole='button'
						accessibilityLabel='关闭过渡详情'
					>
						<Animated.View
							style={[
								StyleSheet.absoluteFill,
								styles.backdrop,
								styles.hidden,
								backdropStyle,
							]}
						/>
					</Pressable>
					<Animated.View
						testID='player-transition-card'
						onStartShouldSetResponder={() => true}
						onLayout={() => setLaidOut(true)}
						style={[
							styles.card,
							{
								left,
								top,
								width: cardWidth,
								height: cardHeight,
								backgroundColor: deck.background,
								borderColor: deck.divider,
							},
							initialCardStyle,
							cardStyle,
						]}
					>
						<Animated.View
							style={[styles.cardContent, styles.hidden, contentStyle]}
						>
							<View
								style={styles.header}
								onLayout={(event) =>
									setHeaderHeight(event.nativeEvent.layout.height)
								}
							>
								<IndicatorDot
									active={
										panelInfo.phase === 'armed' || panelInfo.phase === 'mixing'
									}
									color={deck.outgoing}
								/>
								<Pressable
									style={styles.headerText}
									onLongPress={toggleDebug}
									delayLongPress={350}
									accessibilityRole='button'
									accessibilityLabel='过渡详情，长按切换详细分析'
								>
									<Text
										variant='titleSmall'
										numberOfLines={1}
										style={{ color: deck.text }}
									>
										{title}
									</Text>
									<PanelSubtitle
										info={panelInfo}
										mutedColor={deck.muted}
									/>
								</Pressable>
								<Pressable
									onPress={toggleDebug}
									hitSlop={8}
									style={styles.headerButton}
									accessibilityRole='button'
									accessibilityLabel={debug ? '返回过渡概览' : '查看详细分析'}
									testID='player-transition-debug'
								>
									<Icon
										source={debug ? 'arrow-left' : 'tune-variant'}
										size={20}
										color={deck.muted}
									/>
								</Pressable>
								<Pressable
									onPress={close}
									hitSlop={8}
									style={styles.headerButton}
									accessibilityRole='button'
									accessibilityLabel='关闭'
								>
									<Icon
										source='close'
										size={20}
										color={deck.muted}
									/>
								</Pressable>
							</View>
							<TransitionPanel
								info={panelInfo}
								width={contentWidth}
								debug={debug}
								onContentHeight={setPanelContentHeight}
								deck={deck}
							/>
						</Animated.View>
					</Animated.View>
				</View>
			</Modal>
		</>
	)
}

const styles = StyleSheet.create({
	chip: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		paddingHorizontal: 12,
		paddingVertical: 6,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
	},
	dot: {
		width: 6,
		height: 6,
		borderRadius: 3,
	},
	separator: {
		opacity: 0.6,
		marginHorizontal: -2,
	},
	countdown: {
		fontVariant: ['tabular-nums'],
	},
	tabular: {
		fontVariant: ['tabular-nums'],
	},
	overlay: {
		flex: 1,
	},
	hidden: {
		opacity: 0,
	},
	backdrop: {
		backgroundColor: '#000',
	},
	card: {
		position: 'absolute',
		padding: CARD_PADDING,
		borderWidth: StyleSheet.hairlineWidth,
		shadowColor: '#000',
		shadowOpacity: 0.28,
		shadowRadius: 24,
		shadowOffset: { width: 0, height: 12 },
		elevation: 16,
	},
	cardContent: {
		flex: 1,
		minHeight: 0,
	},
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
		marginBottom: 10,
	},
	headerText: {
		flex: 1,
		minWidth: 0,
		gap: 1,
	},
	headerButton: {
		width: 32,
		height: 32,
		borderRadius: 16,
		alignItems: 'center',
		justifyContent: 'center',
	},
})
