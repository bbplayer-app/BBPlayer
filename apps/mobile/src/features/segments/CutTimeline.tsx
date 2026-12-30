import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type ViewProps, Pressable, StyleSheet, View } from 'react-native'
import AnimateableText from 'react-native-animateable-text'
import {
	GestureDetector,
	usePanGesture,
	usePinchGesture,
	useSimultaneousGestures,
} from 'react-native-gesture-handler'
import { Icon, Text, useTheme } from 'react-native-paper'
import Animated, {
	createAnimatedComponent,
	useAnimatedProps,
	useAnimatedReaction,
	useAnimatedStyle,
	useSharedValue,
	useDerivedValue,
	withTiming,
	type SharedValue,
} from 'react-native-reanimated'
import Svg, { Path, Rect, Text as SvgText } from 'react-native-svg'
import { scheduleOnRN } from 'react-native-worklets'
import { useStore } from 'zustand'

import { MenuView } from '@/components/common/FunctionalMenu'
import { useMenuActions } from '@/hooks/ui/useMenuActions'
import * as Haptics from '@/utils/haptics'
import { formatDurationToHHMMSS } from '@/utils/time'

import { formatTimestamp, type SegmentRange } from './timeline'
import { clamp, MAX_ZOOM } from './timelineGeometry'
import type { CutCursor } from './useCuts'

export interface CutControls {
	pieces: SegmentRange[]
	gaps: SegmentRange[]
	overlaps: SegmentRange[]
	positionStore: CutCursor
	selectedIndex: SharedValue<number>
	focus?: SegmentRange

	previewMs: SharedValue<number>
	onPoint: (index: number, ms: number) => void
	onTrim?: (start: number, end: number, point: number) => void
	onJoin?: (right: number, ms: number) => void
	onEditTime: () => void
	onStart: () => void
	auto: boolean
	onToggleAuto: () => void
	following?: SharedValue<boolean>
	limits?: SegmentRange
	removeFrom?: number
}

interface Props extends CutControls {
	duration: number
}

const zoomWindows = [
	{ ms: 600000, label: '10 分钟' },
	{ ms: 60000, label: '1 分钟' },
	{ ms: 10000, label: '10 秒' },
]

const ZOOM_DURATION = 190
const HEIGHT = 32
const TOUCH_HEIGHT = 52

function JoinHandle({
	x,
	right,
	join,
	cursor,
	left,
	span,
	width,
}: {
	x: number
	right: number
	join: SharedValue<number>
	cursor: SharedValue<number>
	left: number
	span: number
	width: number
}) {
	const { colors } = useTheme()

	const movement = useAnimatedStyle(() => ({
		transform: [
			{
				translateX:
					join.get() === right ? ((cursor.get() - left) * width) / span - x : 0,
			},
		],
	}))

	return (
		<Animated.View
			style={[
				styles.line,
				{ left: x - 1, backgroundColor: colors.onSurface },
				movement,
			]}
		>
			<View style={[styles.grip, { backgroundColor: colors.onSurface }]}>
				<Icon
					source='drag-vertical'
					color={colors.surface}
					size={18}
				/>
			</View>
		</Animated.View>
	)
}

function TimeButton({
	positionStore,
	onEditTime,
	display,
	duration,
}: Pick<CutControls, 'positionStore' | 'onEditTime'> & {
	display: SharedValue<number>
	duration: number
}) {
	const { colors } = useTheme()

	const [time, setTime] = useState(() =>
		formatTimestamp(positionStore.getState().point),
	)

	useAnimatedReaction(
		() => Math.floor(clamp(Math.round(display.get()), 0, duration) / 100),
		(tenths, previous) => {
			if (tenths !== previous)
				scheduleOnRN(setTime, formatTimestamp(tenths * 100))
		},
	)

	return (
		<Pressable
			accessibilityRole='button'
			accessibilityLabel={'定位时间 ' + time}
			onPress={onEditTime}
			style={styles.time}
		>
			<View
				pointerEvents='none'
				style={{ flexShrink: 1 }}
			>
				<Text
					numberOfLines={1}
					adjustsFontSizeToFit
					style={{
						fontSize: 21,
						flexShrink: 1,
						color: colors.primary,
						fontWeight: '600',
						fontVariant: ['tabular-nums'],
					}}
				>
					{time}
				</Text>
			</View>
			<Icon
				source='pencil-outline'
				size={16}
				color={colors.primary}
			/>
		</Pressable>
	)
}

function OverlapHint({ positionStore }: Pick<CutControls, 'positionStore'>) {
	const { colors } = useTheme()
	const index = useStore(positionStore, (state) => state.index)

	return (
		<Text
			variant='bodySmall'
			style={{ flex: 1, color: colors.onSurfaceVariant }}
		>
			重叠区间 · 当前切分第 {index + 1} 首，点列表切换
		</Text>
	)
}

function SkipHint({ store, anchor }: { store: CutCursor; anchor: number }) {
	const empty = useStore(store, (state) => state.point === anchor)
	const { colors } = useTheme()

	return (
		<Text
			style={{
				color: colors.onSurfaceVariant,
				textAlign: 'center',
				fontSize: 12,
				marginVertical: 4,
			}}
		>
			{empty
				? '左右拖动时间轴，选出要跳过的部分'
				: '将跳过红色部分 · 点起点或终点微调'}
		</Text>
	)
}

const SelectedBand = createAnimatedComponent(Rect)

export default function CutTimeline({
	pieces,
	gaps,
	overlaps,
	positionStore,
	selectedIndex,
	focus,

	previewMs,
	onPoint,
	onJoin,
	onTrim,
	onEditTime,
	onStart,
	following,
	auto,
	onToggleAuto,
	limits,
	removeFrom,
	duration,
}: Props) {
	const { colors } = useTheme()
	const [width, setWidth] = useState(0)
	const [view, setView] = useState({ left: 0, zoom: 1 })
	const { zoom, left } = view
	const span = duration / zoom
	const transition = useSharedValue(0)
	const scaleDelta = useSharedValue(0)
	const offset = useSharedValue(0)
	const pivot = useSharedValue(0)
	const maxZoom = Math.max(MAX_ZOOM, duration / 10000)

	const options = [
		{ ms: duration, label: '全曲' },
		...zoomWindows.filter((option) => option.ms < duration),
	]

	if (duration <= 10000) options.push({ ms: duration / 4, label: '局部' })

	const preset = options.find((option) => Math.abs(option.ms - span) < 0.5)
	const windowLabel = preset?.label ?? formatTimestamp(span)
	const indicatorWidth = Math.min(width, Math.max(4, width / zoom))

	const committed = useSharedValue(positionStore.getInitialState().point)
	const cursor = useSharedValue(positionStore.getInitialState().point)
	const join = useSharedValue(-1)
	const trimming = !!onTrim
	const directDrag = useRef(false)
	const edge = useSharedValue<'start' | 'end' | null>(null)
	const active = useSharedValue(false)
	const previousX = useSharedValue(0)
	const speed = useSharedValue(1)
	const fine = useSharedValue(false)

	const display = useDerivedValue(() =>
		following?.get() && !active.get() && !fine.get() && previewMs.get() >= 0
			? previewMs.get()
			: cursor.get(),
	)

	const pinching = useSharedValue(false)
	const pinchScale = useSharedValue(1)
	const focal = useSharedValue(0)

	const ranges = useMemo(
		() => pieces.map(({ startMs, endMs }) => ({ startMs, endMs })),
		[pieces],
	)

	useLayoutEffect(() => {
		function sync({ point }: { point: number }, previous?: { point: number }) {
			committed.set(point)
			// Playback already moved the visible playhead to this point.
			cursor.set(
				following?.get() ? point : withTiming(point, { duration: 135 }),
			)

			const margin = previous && !directDrag.current ? span * 0.12 : 0

			if (point < left || point > left + span) {
				setView({ zoom, left: clamp(point - span / 2, 0, duration - span) })
			} else if (margin && zoom > 1) {
				const origin = clamp(
					clamp(left, point - span + margin, point - margin),
					0,
					duration - span,
				)

				if (origin !== left) setView({ zoom, left: origin })
			}
		}

		sync(positionStore.getState())

		return positionStore.subscribe(sync)
	}, [positionStore, committed, cursor, following, left, span, duration, zoom])

	useEffect(() => {
		if (!focus) return

		const next = clamp(
			duration / (focus.endMs - focus.startMs) / 1.25,
			1,
			MAX_ZOOM,
		)

		const size = duration / next
		setView({
			zoom: next,
			left: clamp((focus.startMs + focus.endMs - size) / 2, 0, duration - size),
		})
	}, [focus, duration])

	function zoomAt(next: number, ms?: number) {
		const point = positionStore.getState().point
		const size = duration / next
		const origin = clamp((ms ?? point) - size / 2, 0, duration - size)
		const nextLeft = clamp(origin, point - size, point)

		if (ms === undefined && width > 0 && next !== zoom) {
			const before = clamp((point - left) / span, 0, 1)
			const after = clamp((point - nextLeft) / size, 0, 1)
			// Limit stretching on large jumps so text and handles stay legible.
			scaleDelta.set(clamp(zoom / next, 0.8, 1.2) - 1)
			pivot.set((after - 0.5) * width)
			offset.set((before - after) * width)
			transition.set(1)
			transition.set(withTiming(0, { duration: ZOOM_DURATION }))
		}

		setView({ zoom: next, left: nextLeft })
	}

	const zoomMenu = useMenuActions((menu) => {
		for (const option of options) {
			menu.add({
				title: option.label,
				state: option === preset ? 'on' : 'off',
				onPress: () => zoomAt(duration / option.ms),
			})
		}
	})

	const overview = useAnimatedStyle(() => ({
		width: withTiming(indicatorWidth, { duration: ZOOM_DURATION }),
		left: withTiming(
			Math.min(width - indicatorWidth, (width * left) / duration),
			{ duration: ZOOM_DURATION },
		),
		opacity: withTiming(zoom > 1 ? 1 : 0, { duration: ZOOM_DURATION }),
	}))

	const pinch = usePinchGesture({
		onActivate: () => {
			transition.set(0)
			pinching.set(true)
			cursor.set(committed.get())
			join.set(-1)
			edge.set(null)
		},
		onUpdate: (event) => {
			focal.set(event.focalX)
			pinchScale.set(clamp(event.scale, 1 / zoom, maxZoom / zoom))
		},
		onFinalize: (event) => {
			if (!event.canceled && pinching.get())
				scheduleOnRN(
					zoomAt,
					zoom * pinchScale.get(),
					left + span * clamp(focal.get() / width, 0, 1),
				)
			pinchScale.set(1)
		},
	})

	// Only the moving handle and time label update during a drag.
	function precision(translationY: number) {
		'worklet'
		const next = translationY < -85 ? 0.05 : translationY < -36 ? 0.2 : 1

		if (speed.get() !== next) {
			speed.set(next)
			scheduleOnRN(Haptics.performHaptics, Haptics.AndroidHaptics.Clock_Tick)
		}

		return next
	}

	function update(ms: number) {
		'worklet'
		const right = join.get()

		const proposed = clamp(
			Math.round(ms),
			limits?.startMs ?? 0,
			limits?.endMs ?? duration,
		)

		if (right > 0) {
			cursor.set(
				clamp(proposed, ranges[right - 1].startMs + 1, ranges[right].endMs - 1),
			)

			return
		}

		if (edge.get() === 'start')
			cursor.set(Math.min(proposed, ranges[0].endMs - 1))
		else if (edge.get() === 'end')
			cursor.set(Math.max(proposed, ranges[0].startMs + 1))
		else cursor.set(proposed)
	}

	function finishDrag(
		right: number,
		ms: number,
		handle: 'start' | 'end' | null,
	) {
		// Store subscriptions run synchronously. Keep the overview fixed under the finger.
		directDrag.current = true
		finish(right, ms, handle)
		directDrag.current = false
	}

	function finish(right: number, ms: number, handle: 'start' | 'end' | null) {
		if (handle && onTrim) {
			onTrim(
				handle === 'start' ? ms : ranges[0].startMs,
				handle === 'end' ? ms : ranges[0].endMs,
				ms,
			)

			return
		}

		if (onTrim) {
			onPoint(0, ms)

			return
		}

		if (right > 0) {
			onJoin?.(right, ms)
			cursor.set(committed.get())

			return
		}

		const selected = positionStore.getState().index

		if (limits) {
			const point = clamp(ms, limits.startMs, limits.endMs)
			cursor.set(point)
			onPoint(selected, point)

			return
		}

		const contains = (r: SegmentRange) =>
			ms >= r.startMs &&
			(ms < r.endMs || (ms === duration && r.endMs === duration))

		const i = contains(ranges[selected]) ? selected : ranges.findIndex(contains)

		if (i < 0) {
			cursor.set(committed.get())

			return
		}

		const range = ranges[i]

		const next =
			range.endMs - range.startMs < 2
				? range.startMs
				: clamp(ms, range.startMs, range.endMs - 1)

		cursor.set(next)
		onPoint(i, next)
	}

	const accessibilityProps = useAnimatedProps(() => ({
		accessibilityValue: { text: formatTimestamp(committed.get()) },
	}))

	function adjustable(
		step: number,
	): Pick<
		ViewProps,
		| 'accessible'
		| 'accessibilityRole'
		| 'accessibilityActions'
		| 'onAccessibilityAction'
	> {
		return {
			accessible: true,
			accessibilityRole: 'adjustable',
			accessibilityActions: [{ name: 'increment' }, { name: 'decrement' }],
			onAccessibilityAction: ({ nativeEvent: { actionName } }) => {
				if (actionName !== 'increment' && actionName !== 'decrement') return

				const live = following?.get() ? previewMs.get() : -1
				const point = live >= 0 ? live : positionStore.getState().point

				const next =
					Math.round(point) + (actionName === 'increment' ? step : -step)

				onStart()
				finish(
					-1,
					clamp(next, limits?.startMs ?? 0, limits?.endMs ?? duration),
					null,
				)
			},
		}
	}

	const pan = usePanGesture({
		enabled: width > 0,
		minDistance: 0,
		shouldCancelWhenOutside: false,
		onBegin: (event) => {
			transition.set(0)
			pinching.set(false)
			active.set(false)
			let target = -1
			let nearest = 17

			if (!limits && event.y < 29) {
				for (let i = 1; i < ranges.length; i++) {
					if (ranges[i - 1].endMs !== ranges[i].startMs) continue

					const distance = Math.abs(
						((ranges[i].startMs - left) / span) * width - event.x,
					)

					if (distance < nearest) {
						nearest = distance
						target = i
					}
				}
			}

			edge.set(null)

			if (trimming && event.y < 32) {
				const startX = ((ranges[0].startMs - left) * width) / span
				const endX = ((ranges[0].endMs - left) * width) / span
				const a = startX >= 0 ? Math.abs(startX - event.x) : Infinity
				const b = endX <= width ? Math.abs(endX - event.x) : Infinity

				if (Math.min(a, b) <= 20) {
					const close = a < 20 && b < 20 && endX - startX < 12
					const start = close ? event.y < 16 : a <= b
					edge.set(start ? 'start' : 'end')
				}
			}

			join.set(target)
			const at = left + (event.x / width) * span

			previousX.set(0)

			// Preserve the grab offset when the finger lands near the playhead.
			const current = display.get()

			const grab =
				current >= left &&
				current <= left + span &&
				(Math.abs(current - at) * width) / span <= 12

			cursor.set(
				edge.get() === 'start'
					? ranges[0].startMs
					: edge.get() === 'end'
						? ranges[0].endMs
						: target > 0
							? ranges[target].startMs
							: grab
								? current
								: clamp(at, limits?.startMs ?? 0, limits?.endMs ?? duration),
			)
			scheduleOnRN(onStart)
		},
		onActivate: () => {
			active.set(true)
			scheduleOnRN(Haptics.performHaptics, Haptics.AndroidHaptics.Drag_Start)
		},
		onUpdate: (event) => {
			if (event.numberOfPointers > 1) {
				transition.set(0)
				pinching.set(true)

				return
			}

			if (!pinching.get()) {
				const scale = precision(event.translationY)
				const delta = event.translationX - previousX.get()
				previousX.set(event.translationX)
				update(cursor.get() + (delta / width) * span * scale)
			}
		},
		onFinalize: (event) => {
			if (pinching.get() || (event.canceled && active.get()))
				cursor.set(committed.get())
			else
				scheduleOnRN(
					finishDrag,
					join.get(),
					Math.round(cursor.get()),
					edge.get(),
				)
			edge.set(null)
			join.set(-1)
			speed.set(1)
			active.set(false)
		},
	})

	const gesture = useSimultaneousGestures(pan, pinch)

	// The overview handles long jumps. The centred ruler moves at 40 dp/s,
	// with incremental deltas so changing precision never moves the cut.
	const ruler = usePanGesture({
		enabled: width > 0,
		activeOffsetX: [-3, 3],
		failOffsetY: [-12, 12],
		shouldCancelWhenOutside: false,
		onActivate: () => {
			cursor.set(display.get())
			fine.set(true)
			previousX.set(0)
			scheduleOnRN(onStart)
			scheduleOnRN(Haptics.performHaptics, Haptics.AndroidHaptics.Drag_Start)
		},
		onUpdate: (event) => {
			const next = precision(event.translationY)
			const delta = event.translationX - previousX.get()
			previousX.set(event.translationX)
			cursor.set(
				clamp(
					cursor.get() + delta * 25 * next,
					limits?.startMs ?? 0,
					limits?.endMs ?? duration,
				),
			)
		},
		onFinalize: (event) => {
			if (!fine.get()) return

			if (event.canceled) cursor.set(committed.get())
			else scheduleOnRN(finish, -1, Math.round(cursor.get()), null)
			fine.set(false)
			speed.set(1)
		},
	})

	const hint = useAnimatedProps(() => {
		const right = join.get()

		if (right > 0 && right < ranges.length) {
			const point = Math.round(cursor.get())

			return {
				text:
					'左段 ' +
					formatTimestamp(point - ranges[right - 1].startMs) +
					'   ·   右段 ' +
					formatTimestamp(ranges[right].endMs - point),
			}
		}

		const rate = speed.get()

		return {
			text:
				rate === 1
					? '左右微调 · 上滑减速'
					: rate === 0.2
						? '精细调整 · ⅕×'
						: '精细调整 · 1/20×',
		}
	})

	const removal = useAnimatedStyle(() => {
		if (removeFrom === undefined) return { left: 0, width: 0 }
		const start = clamp(((removeFrom - left) * width) / span, 0, width)
		const end = clamp(((cursor.get() - left) * width) / span, 0, width)

		return { left: Math.min(start, end), width: Math.abs(end - start) }
	})

	const thumb = useAnimatedStyle(() => ({
		opacity: join.get() > 0 || edge.get() ? 0 : 1,
		transform: [
			{
				translateX:
					clamp(((display.get() - left) / span) * width, 0, width) +
					offset.get() * transition.get(),
			},
			{ scale: active.get() || fine.get() ? 1.18 : 1 },
		],
	}))

	const ticks = useAnimatedStyle(() => ({
		transform: [{ translateX: -(display.get() % 1000) / 25 }],
	}))

	const tickPath = useMemo(() => {
		let d = ''

		for (let i = -Math.ceil(width / 16); i <= Math.ceil(width / 16) + 5; i++) {
			d += 'M' + (width / 2 + i * 8) + ' 0v' + (i % 5 === 0 ? 23 : 10)
		}

		return d
	}, [width])

	const preview = useAnimatedStyle(() => ({
		opacity: previewMs.get() < left || previewMs.get() > left + span ? 0 : 1,
		transform: [{ translateX: ((previewMs.get() - left) / span) * width }],
	}))

	const scaled = useAnimatedStyle(() => {
		const remaining = transition.get()
		const stretch = scaleDelta.get() * remaining

		return {
			transform: [
				{ translateX: offset.get() * remaining - pivot.get() * stretch },
				{ scaleX: pinchScale.get() * (1 + stretch) },
			],
		}
	})

	const selection = useDerivedValue(() => {
		const range = ranges[selectedIndex.get()]

		if (!range) return { start: 0, end: 0 }
		const start = edge.get() === 'start' ? cursor.get() : range.startMs
		const end = edge.get() === 'end' ? cursor.get() : range.endMs

		return {
			start: ((start - left) * width) / span,
			end: ((end - left) * width) / span,
		}
	})

	const highlight = useAnimatedProps(() => {
		const { start, end } = selection.get()
		const x = clamp(start, 0, width)

		return { x, width: clamp(end, 0, width) - x }
	})

	const startHandle = useAnimatedStyle(() => ({
		opacity: selection.get().start < 0 ? 0 : 1,
		transform: [{ translateX: selection.get().start }],
	}))

	const endHandle = useAnimatedStyle(() => ({
		opacity: selection.get().end > width ? 0 : 1,
		transform: [{ translateX: selection.get().end - 16 }],
	}))

	const boundary = !onJoin && limits !== undefined

	const bands = useMemo(() => {
		let path = ''
		let stripes = ''

		for (const gap of gaps) {
			const a = clamp(((gap.startMs - left) * width) / span, 0, width)
			const b = clamp(((gap.endMs - left) * width) / span, 0, width)

			if (a >= b) continue

			for (let x = a - HEIGHT + 7; x < b; x += 7) {
				const start = Math.max(a, x)
				const end = Math.min(b, x + HEIGHT)
				stripes +=
					'M' +
					start +
					' ' +
					(HEIGHT - start + x) +
					'L' +
					end +
					' ' +
					(HEIGHT - end + x)
			}
		}

		const handles: { x: number; right: number }[] = []
		const labels: { x: number; index: number; text: string }[] = []
		let last = -30

		for (const [i, range] of ranges.entries()) {
			if (range.endMs <= left || range.startMs >= left + span) continue
			const a = clamp(((range.startMs - left) * width) / span, 0, width)
			const b = clamp(((range.endMs - left) * width) / span, 0, width)

			const label = boundary
				? i === 0
					? '上一首'
					: '下一首'
				: '第 ' + (i + 1) + ' 首'

			if (ranges.length > 1 && b - a > (boundary ? 42 : 34)) {
				labels.push({
					x: (a + b) / 2,
					index: i,
					text: boundary || b - a >= 64 ? label : String(i + 1),
				})
			}

			path += 'M' + a + ' 0H' + b + 'V' + HEIGHT + 'H' + a + 'Z'

			if (
				i > 0 &&
				ranges[i - 1].endMs === range.startMs &&
				range.startMs >= left &&
				a - last > 14
			) {
				handles.push({ x: a, right: i })
				last = a
			}
		}

		let overlay = ''

		for (const range of overlaps) {
			const a = clamp(((range.startMs - left) * width) / span, 0, width)
			const b = clamp(((range.endMs - left) * width) / span, 0, width)

			if (a < b) overlay += 'M' + a + ' 0H' + b + 'V' + HEIGHT + 'H' + a + 'Z'
		}

		return { path, stripes, handles, overlay, labels }
	}, [ranges, overlaps, left, span, width, boundary, gaps])

	return (
		<View>
			<View style={styles.row}>
				<Pressable
					accessibilityRole='switch'
					accessibilityLabel='松手试听'
					accessibilityState={{ checked: auto }}
					onPress={onToggleAuto}
					hitSlop={6}
					style={[
						styles.auto,
						{
							backgroundColor: auto
								? colors.primaryContainer
								: colors.surfaceVariant,
						},
					]}
				>
					<Icon
						source={auto ? 'volume-high' : 'volume-off'}
						size={15}
						color={auto ? colors.onPrimaryContainer : colors.onSurfaceVariant}
					/>
					<Text
						variant='labelSmall'
						style={{
							color: auto ? colors.onPrimaryContainer : colors.onSurfaceVariant,
						}}
					>
						松手试听
					</Text>
				</Pressable>
				<TimeButton
					positionStore={positionStore}
					onEditTime={onEditTime}
					display={display}
					duration={duration}
				/>
				<MenuView {...zoomMenu}>
					<Pressable
						accessibilityRole='button'
						accessibilityLabel={'缩放时间轴，当前显示' + windowLabel}

						style={[
							styles.auto,
							{
								minHeight: 40,
								backgroundColor:
									zoom > 1 ? colors.primaryContainer : colors.surfaceVariant,
							},
						]}
					>
						<Icon
							source='magnify'
							size={18}
							color={colors.primary}
						/>
						<Text
							variant='labelMedium'
							style={{ color: colors.primary }}
						>
							{zoom === 1 || !preset ? '缩放' : preset.label}
						</Text>
						<Icon
							source='chevron-down'
							size={15}
							color={colors.primary}
						/>
					</Pressable>
				</MenuView>
			</View>
			<View
				style={{
					height: 3,
					marginBottom: 5,
					borderRadius: 2,
					backgroundColor: zoom > 1 ? colors.outlineVariant : 'transparent',
				}}
			>
				<Animated.View
					style={[
						{ height: 3, backgroundColor: colors.primary, borderRadius: 2 },
						overview,
					]}
				/>
			</View>
			<GestureDetector gesture={gesture}>
				<Animated.View
					animatedProps={accessibilityProps}
					testID={trimming ? 'segment-range' : 'cut-progress'}
					{...adjustable(1000)}
					onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
					accessibilityLabel='时间轴定位'
					accessibilityHint='每次调整 1 秒'
					style={{ height: TOUCH_HEIGHT }}
				>
					<View
						pointerEvents='none'
						style={StyleSheet.absoluteFill}
					>
						<View
							style={{
								marginTop: (TOUCH_HEIGHT - HEIGHT) / 2,
								height: HEIGHT,
								borderRadius: 9,
								backgroundColor: colors.surface,
								overflow: 'hidden',
							}}
						>
							<Animated.View style={scaled}>
								<Svg
									height={HEIGHT}
									width={width}
								>
									{bands.stripes && (
										<Path
											d={bands.stripes}
											stroke={colors.outlineVariant}
											strokeWidth={1.5}
										/>
									)}
									{!trimming && bands.path && (
										<Path
											d={bands.path}
											fill={colors.surfaceVariant}
										/>
									)}
									<SelectedBand
										animatedProps={highlight}
										height={HEIGHT}
										fill={colors.primaryContainer}
									/>
									{bands.overlay ? (
										<Path
											d={bands.overlay}
											fill={colors.tertiary}
											fillOpacity={0.34}
										/>
									) : null}
									{bands.labels.map(({ x, index, text }) => (
										<SvgText
											key={index}
											x={x}
											y={HEIGHT / 2 + 4}
											textAnchor='middle'
											fontSize={12}
											fill={colors.onSurfaceVariant}
										>
											{text}
										</SvgText>
									))}
								</Svg>
								{trimming &&
									[
										{ style: startHandle, icon: 'chevron-right' },
										{ style: endHandle, icon: 'chevron-left' },
									].map(({ style, icon }) => (
										<Animated.View
											key={icon}
											style={[
												{
													position: 'absolute',
													top: 0,
													width: 16,
													height: HEIGHT,
													justifyContent: 'center',
													backgroundColor: colors.primary,
													borderRadius: 4,
												},
												style,
											]}
										>
											<Icon
												size={16}
												color={colors.onPrimary}
												source={icon}
											/>
										</Animated.View>
									))}
								{removeFrom !== undefined && (
									<Animated.View
										style={[
											{
												position: 'absolute',
												top: 0,
												bottom: 0,
												backgroundColor: colors.errorContainer,
												borderColor: colors.error,
												borderLeftWidth: 2,
												borderRightWidth: 2,
											},
											removal,
										]}
									/>
								)}
								{!limits &&
									bands.handles.map(({ x, right }) => (
										<JoinHandle
											key={right}
											x={x}
											right={right}
											join={join}
											cursor={cursor}
											left={left}
											span={span}
											width={width}
										/>
									))}
							</Animated.View>
							<Animated.View
								style={[
									styles.line,
									{ backgroundColor: colors.tertiary },
									preview,
								]}
							/>
						</View>
						<Animated.View
							style={[
								styles.thumb,
								{
									top: (TOUCH_HEIGHT + HEIGHT) / 2 - 12,
									backgroundColor: colors.primary,
									borderColor: colors.surface,
								},
								thumb,
							]}
						/>
					</View>
				</Animated.View>
			</GestureDetector>
			<View style={[styles.row, { marginTop: -5, marginBottom: 7 }]}>
				<Text variant='labelSmall'>
					{formatDurationToHHMMSS(Math.floor(left / 1000))}
				</Text>
				{trimming ? (
					<Text variant='labelSmall'>拖动两端截取片段</Text>
				) : (
					(ranges.length > 1 || bands.stripes.length > 0) && (
						<View
							style={{
								flexDirection: 'row',
								alignItems: 'center',
								gap: 5,
								flexShrink: 1,
							}}
						>
							<View
								style={{
									width: 11,
									height: 11,
									borderRadius: 3,
									backgroundColor: colors.primaryContainer,
								}}
							/>
							<Text
								variant='labelSmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{boundary ? '正在调整' : '当前曲目'}
							</Text>
							{bands.stripes.length > 0 && (
								<>
									<Svg
										width={13}
										height={11}
									>
										<Path
											d='M0 6L6 0M0 11L11 0M5 11L13 3M10 11L13 8'
											stroke={colors.outline}
											strokeWidth={1.5}
										/>
									</Svg>
									<Text
										variant='labelSmall'
										style={{ color: colors.onSurfaceVariant }}
									>
										已跳过
									</Text>
								</>
							)}
						</View>
					)
				)}
				<Text variant='labelSmall'>
					{formatDurationToHHMMSS(Math.floor((left + span) / 1000))}
				</Text>
			</View>
			<GestureDetector gesture={ruler}>
				<Animated.View
					animatedProps={accessibilityProps}
					testID='cut-ruler'
					{...adjustable(100)}
					accessibilityLabel='时间轴微调'
					accessibilityHint='每次调整 0.1 秒'
					style={{
						height: 44,
						borderRadius: 12,
						backgroundColor: colors.surfaceVariant,
						overflow: 'hidden',
						alignItems: 'center',
						paddingTop: 4,
					}}
				>
					<Animated.View
						pointerEvents='none'
						style={[{ position: 'absolute', left: 0, top: 4 }, ticks]}
					>
						<Svg
							width={width + 40}
							height={26}
						>
							<Path
								d={tickPath}
								stroke={colors.onSurfaceVariant}
								strokeWidth={1.25}
								strokeOpacity={0.65}
							/>
						</Svg>
					</Animated.View>
					<View
						pointerEvents='none'
						style={{ width: 2, height: 24, backgroundColor: colors.primary }}
					/>
					<View
						pointerEvents='none'
						style={{
							borderBottomColor: colors.primary,
							borderBottomWidth: 8,
							borderLeftWidth: 6,
							borderRightWidth: 6,
							borderLeftColor: 'transparent',
							borderRightColor: 'transparent',
						}}
					/>
				</Animated.View>
			</GestureDetector>
			{removeFrom !== undefined ? (
				<SkipHint
					store={positionStore}
					anchor={removeFrom}
				/>
			) : (
				<AnimateableText
					animatedProps={hint}
					numberOfLines={1}
					adjustsFontSizeToFit
					style={{
						color: colors.onSurfaceVariant,
						textAlign: 'center',
						fontSize: 12,
						fontVariant: ['tabular-nums'],
						marginVertical: 4,
					}}
				/>
			)}
			{bands.overlay && !limits ? (
				<View
					style={{
						flexDirection: 'row',
						alignItems: 'center',
						gap: 6,
						marginTop: 6,
					}}
				>
					<View
						style={{
							width: 12,
							height: 12,
							borderRadius: 3,
							backgroundColor: colors.tertiary,
							opacity: 0.45,
						}}
					/>
					<OverlapHint positionStore={positionStore} />
				</View>
			) : null}
		</View>
	)
}

const styles = StyleSheet.create({
	row: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
	},
	auto: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 4,
		borderRadius: 18,
		paddingHorizontal: 9,
		minHeight: 32,
	},
	time: {
		flexShrink: 1,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		minHeight: 44,
	},
	thumb: {
		position: 'absolute',
		left: -10,
		width: 20,
		height: 20,
		borderRadius: 10,
		borderWidth: 2,
	},
	line: { position: 'absolute', width: 2, top: 0, height: HEIGHT, left: -1 },
	grip: {
		alignItems: 'center',
		justifyContent: 'center',
		width: 18,
		height: 19,
		borderBottomLeftRadius: 6,
		borderBottomRightRadius: 6,
		left: -8,
	},
})
