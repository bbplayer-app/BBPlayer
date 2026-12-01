import ImageThemeColors from '@bbplayer/image-theme-colors'
import { NumberFlow } from 'number-flow-react-native'
import { useEffect, useState } from 'react'
import {
	Image as RNImage,
	type StyleProp,
	StyleSheet,
	type TextStyle,
	useWindowDimensions,
	View,
	type ViewStyle,
} from 'react-native'
import { Text } from 'react-native-paper'
import Animated, {
	Easing,
	FadeIn,
	FadeInDown,
	FadeOut,
	Keyframe,
	useAnimatedStyle,
	useSharedValue,
	withDelay,
	withTiming,
} from 'react-native-reanimated'
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg'

import { hueFromHex, makeStyles } from './palette'

const EASE_OUT = Easing.out(Easing.cubic)

/** 每页的入场都压在 1.2~1.4 秒内结束，剩下的时间留给阅读 */
export function revealDelay(order: number) {
	return 60 + order * 90
}

/** 页面里逐项出现的元素，order 决定先后；需要单独编排时直接给 delay */
export function Reveal({
	order = 0,
	delay,
	children,
	style,
}: {
	order?: number
	delay?: number
	children: React.ReactNode
	style?: StyleProp<ViewStyle>
}) {
	return (
		<Animated.View
			entering={FadeInDown.delay(delay ?? revealDelay(order))
				.duration(420)
				.easing(EASE_OUT)
				.withInitialValues({ transform: [{ translateY: 14 }] })}
			style={style}
		>
			{children}
		</Animated.View>
	)
}

/** 主视觉（封面、头像、分享卡）轻微放大着定格，不做回弹 */
export function focusIn(delay: number, duration = 520) {
	return new Keyframe({
		0: { opacity: 0, transform: [{ scale: 0.92 }, { translateY: 8 }] },
		100: {
			opacity: 1,
			transform: [{ scale: 1 }, { translateY: 0 }],
			easing: EASE_OUT,
		},
	})
		.delay(delay)
		.duration(duration)
}

/** 从 0 滚动到目标值的数字 */
export function CountUp({
	value,
	delay = 200,
	style,
	suffix,
}: {
	value: number
	delay?: number
	style?: TextStyle
	suffix?: string
}) {
	const [shown, setShown] = useState(0)

	useEffect(() => {
		const timer = setTimeout(() => setShown(value), delay)

		return () => clearTimeout(timer)
	}, [value, delay])

	return (
		<NumberFlow
			value={shown}
			suffix={suffix}
			format={{ useGrouping: true }}
			style={style}
		/>
	)
}

/** 从底部长出来的柱子 */
export function GrowBar({
	ratio,
	delay,
	color,
	height,
	duration = 520,
}: {
	ratio: number
	delay: number
	color: string
	height: number
	duration?: number
}) {
	const styles = useStyles()

	const progress = useSharedValue(0)

	useEffect(() => {
		progress.value = withDelay(
			delay,
			withTiming(ratio, { duration, easing: EASE_OUT }),
		)
	}, [delay, duration, progress, ratio])

	const style = useAnimatedStyle(() => ({
		height: Math.max(2, progress.value * height),
	}))

	return (
		<Animated.View style={[styles.bar, { backgroundColor: color }, style]} />
	)
}

/** 从左往右填满的横条 */
export function GrowLine({
	ratio,
	delay,
	color,
	thickness = 3,
	duration = 700,
}: {
	ratio: number
	delay: number
	color: string
	thickness?: number
	duration?: number
}) {
	const styles = useStyles()

	const progress = useSharedValue(0)

	useEffect(() => {
		progress.value = withDelay(
			delay,
			withTiming(ratio, { duration, easing: EASE_OUT }),
		)
	}, [delay, duration, progress, ratio])

	const style = useAnimatedStyle(() => ({ width: `${progress.value * 100}%` }))

	return (
		<View
			style={[
				styles.lineTrack,
				{ height: thickness, borderRadius: thickness / 2 },
			]}
		>
			<Animated.View
				style={[
					styles.lineFill,
					{ backgroundColor: color, borderRadius: thickness / 2 },
					style,
				]}
			/>
		</View>
	)
}

/**
 * 从图片里取主色的色相，配色由 palette.ts 统一生成。
 * done 表示取色已结束（成功或失败），调用方据此决定什么时候开始展示，避免配色中途跳变
 */
const IMAGE_HUE_TIMEOUT_MS = 3000

export function useImageHue(url: string | null | undefined) {
	const [result, setResult] = useState<{
		url: string | null | undefined
		hue: number | null
	}>({ url: undefined, hue: null })

	useEffect(() => {
		if (!url) return
		let settled = false

		// 原生取色要先下载图片，网络卡住时不能让整份报告一直等着
		const timeout = setTimeout(() => {
			if (settled) return
			settled = true
			setResult({ url, hue: null })
		}, IMAGE_HUE_TIMEOUT_MS)

		ImageThemeColors.extractThemeColorAsync(url)
			.then((colors) => {
				const hex =
					colors?.vibrant?.hex ??
					colors?.darkVibrant?.hex ??
					colors?.dominant?.hex

				if (settled) return
				settled = true
				clearTimeout(timeout)
				setResult({ url, hue: hex ? hueFromHex(hex) : null })
			})
			.catch(() => {
				// 取色失败就退回到按数据生成的色相，不影响阅读
				if (settled) return
				settled = true
				clearTimeout(timeout)
				setResult({ url, hue: null })
			})

		return () => {
			settled = true
			clearTimeout(timeout)
		}
	}, [url])

	return { hue: result.hue, done: !url || result.url === url }
}

/**
 * 背景：深色底 + 左上角一束光 + 超大号的页面关键词 + 一层静态颗粒。
 * 停在某页时完全静止，只在换页时把光和字交叉淡入淡出
 */
const GRAIN = require('../../../assets/images/year-in-review/grain.png')
const GRAIN_TILE = 256

export function StoryBackground({
	pageKey,
	accent,
	watermark,
}: {
	pageKey: string
	accent: string
	watermark: string
}) {
	const styles = useStyles()

	const { width, height } = useWindowDimensions()
	const glow = Math.max(width, height) * 1.1
	const gradientId = `glow-${pageKey}`

	return (
		<View
			style={StyleSheet.absoluteFill}
			pointerEvents='none'
		>
			<Animated.View
				key={`glow-${pageKey}-${accent}`}
				entering={FadeIn.duration(450).easing(EASE_OUT)}
				exiting={FadeOut.duration(450)}
				style={[
					styles.glow,
					{ width: glow, height: glow, top: -glow * 0.45, left: -glow * 0.4 },
				]}
			>
				<Svg
					width={glow}
					height={glow}
				>
					<Defs>
						<RadialGradient
							id={gradientId}
							cx='50%'
							cy='50%'
							r='50%'
						>
							<Stop
								offset='0'
								stopColor={accent}
								stopOpacity={0.9}
							/>
							<Stop
								offset='0.45'
								stopColor={accent}
								stopOpacity={0.35}
							/>
							<Stop
								offset='1'
								stopColor={accent}
								stopOpacity={0}
							/>
						</RadialGradient>
					</Defs>
					<Rect
						width={glow}
						height={glow}
						fill={`url(#${gradientId})`}
					/>
				</Svg>
			</Animated.View>
			{watermark.length > 0 && (
				<Animated.View
					key={`mark-${pageKey}`}
					entering={new Keyframe({
						0: { opacity: 0, transform: [{ translateX: 28 }] },
						100: {
							opacity: 1,
							transform: [{ translateX: 0 }],
							easing: EASE_OUT,
						},
					}).duration(700)}
					exiting={FadeOut.duration(200)}
					style={styles.watermarkWrap}
				>
					<Text
						style={styles.watermark}
						numberOfLines={1}
					>
						{watermark}
					</Text>
				</Animated.View>
			)}
			{/* 静态颗粒，盖住暗色渐变的色带。Android 上 resizeMode='repeat' 只画了一块，手动平铺 */}
			<View style={[StyleSheet.absoluteFill, styles.grain]}>
				{Array.from(
					{
						length:
							Math.ceil(width / GRAIN_TILE) * Math.ceil(height / GRAIN_TILE),
					},
					(_, i) => (
						<RNImage
							key={`grain-${i}`}
							source={GRAIN}
							style={{
								position: 'absolute',
								width: GRAIN_TILE,
								height: GRAIN_TILE,
								left: (i % Math.ceil(width / GRAIN_TILE)) * GRAIN_TILE,
								top: Math.floor(i / Math.ceil(width / GRAIN_TILE)) * GRAIN_TILE,
							}}
						/>
					),
				)}
			</View>
		</View>
	)
}

const useStyles = makeStyles((palette) =>
	StyleSheet.create({
		bar: {
			width: '100%',
			borderTopLeftRadius: 3,
			borderTopRightRadius: 3,
		},
		lineTrack: {
			backgroundColor: palette.track,
			overflow: 'hidden',
		},
		lineFill: {
			height: '100%',
		},
		glow: {
			position: 'absolute',
			opacity: 0.75,
		},
		watermarkWrap: {
			position: 'absolute',
			right: -12,
			bottom: 24,
			left: -12,
			alignItems: 'flex-end',
		},
		watermark: {
			color: palette.text,
			opacity: 0.05,
			fontSize: 180,
			lineHeight: 190,
			fontWeight: '900',
			letterSpacing: -8,
			includeFontPadding: false,
		},
		grain: {
			opacity: 0.05,
		},
	}),
)
