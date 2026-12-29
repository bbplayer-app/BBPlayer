import {
	useEffect,
	useLayoutEffect,
	useMemo,
	useState,
	type ReactNode,
} from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import AnimateableText from 'react-native-animateable-text'
import {
	GestureDetector,
	usePanGesture,
	usePinchGesture,
	useSimultaneousGestures,
} from 'react-native-gesture-handler'
import { Icon, IconButton, Text, useTheme } from 'react-native-paper'
import Animated, {
	createAnimatedComponent,
	useAnimatedProps,
	useAnimatedStyle,
	useSharedValue,
	withTiming,
	type SharedValue,
} from 'react-native-reanimated'
import Svg, { Path, Rect } from 'react-native-svg'
import { scheduleOnRN } from 'react-native-worklets'
import { useStore } from 'zustand'

import * as Haptics from '@/utils/haptics'
import { formatDurationToHHMMSS } from '@/utils/time'

import { formatTimestamp, type SegmentRange } from './timeline'
import type { CutCursor } from './useCuts'
import {
	clamp,
	HEIGHT,
	MAX_ZOOM,
	snapBoundary,
	waveformPath,
} from './waveformGeometry'

export interface CutControls {
	pieces: SegmentRange[]
	overlaps: SegmentRange[]
	positionStore: CutCursor
	selectedIndex: SharedValue<number>
	focus?: SegmentRange
	previewActive: boolean
	previewMs: SharedValue<number>
	onPoint: (index: number, ms: number) => void
	onJoin: (right: number, ms: number) => void
	onEditTime: () => void
	onStart: () => void
}

interface Props extends CutControls {
	duration: number
	peaks?: number[]
	maximum: number
	loading?: string
}

const handle = 36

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
	children,
}: Pick<CutControls, 'positionStore' | 'onEditTime'> & {
	children: ReactNode
}) {
	const point = useStore(positionStore, (state) => state.point)

	return (
		<Pressable
			accessibilityRole='button'
			accessibilityLabel={'输入切分时间 ' + formatTimestamp(point)}
			onPress={onEditTime}
			style={styles.time}
		>
			{children}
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

const SelectedBand = createAnimatedComponent(Rect)

export default function CutTimeline({
	pieces,
	overlaps,
	positionStore,
	selectedIndex,
	focus,
	previewActive,
	previewMs,
	onPoint,
	onJoin,
	onEditTime,
	onStart,
	duration,
	peaks,
	maximum,
	loading,
}: Props) {
	const { colors } = useTheme()
	const [width, setWidth] = useState(0)
	const [view, setView] = useState({ left: 0, zoom: 1 })
	const { zoom, left } = view
	const span = duration / zoom
	const committed = useSharedValue(positionStore.getInitialState().point)
	const cursor = useSharedValue(positionStore.getInitialState().point)
	const join = useSharedValue(-1)
	const original = useSharedValue(0)
	const pinching = useSharedValue(false)
	const pinchScale = useSharedValue(1)
	const focal = useSharedValue(0)
	const lastTick = useSharedValue(0)
	const snapped = useSharedValue(false)
	const active = useSharedValue(false)

	const ranges = useMemo(
		() => pieces.map(({ startMs, endMs }) => ({ startMs, endMs })),
		[pieces],
	)

	const path = useMemo(
		() =>
			peaks && width
				? waveformPath(peaks, maximum, width, left / duration, zoom)
				: '',
		[peaks, maximum, width, left, duration, zoom],
	)

	// Keep gesture state on the UI thread. Recenter only when a jump leaves the viewport.
	useLayoutEffect(() => {
		function sync({ point }: { point: number }) {
			committed.set(point)
			cursor.set(withTiming(point, { duration: 135 }))

			if (point < left || point > left + span) {
				setView({ zoom, left: clamp(point - span / 2, 0, duration - span) })
			}
		}

		sync(positionStore.getState())

		return positionStore.subscribe(sync)
	}, [positionStore, committed, cursor, left, span, duration, zoom])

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
		setView({ zoom: next, left: clamp(origin, point - size, point) })
	}

	const pinch = usePinchGesture({
		onActivate: () => {
			pinching.set(true)
			cursor.set(committed.get())
			join.set(-1)
		},
		onUpdate: (event) => {
			focal.set(event.focalX)
			pinchScale.set(clamp(event.scale, 1 / zoom, MAX_ZOOM / zoom))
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
	function update(ms: number) {
		'worklet'
		const right = join.get()
		const proposed = clamp(Math.round(ms), 0, duration)

		const quiet = snapBoundary(
			proposed,
			peaks,
			duration,
			Math.min(150, (span * 6) / width),
		)

		const hit = quiet !== proposed

		if (hit && !snapped.get() && Date.now() - lastTick.get() > 100) {
			lastTick.set(Date.now())
			scheduleOnRN(Haptics.performHaptics, Haptics.AndroidHaptics.Clock_Tick)
		}

		snapped.set(hit)

		if (right > 0) {
			cursor.set(
				clamp(quiet, ranges[right - 1].startMs + 1, ranges[right].endMs - 1),
			)

			return
		}

		cursor.set(quiet)
	}

	function finish(right: number, ms: number) {
		if (right > 0) {
			onJoin(right, ms)
			cursor.set(committed.get())

			return
		}

		const selected = positionStore.getState().index
		const contains = (r: SegmentRange) => ms >= r.startMs && ms < r.endMs
		const i = contains(ranges[selected]) ? selected : ranges.findIndex(contains)

		if (i < 0) {
			cursor.set(committed.get())

			return
		}

		const range = ranges[i]

		const next =
			range.endMs - range.startMs < 2
				? range.startMs
				: clamp(ms, range.startMs + 1, range.endMs - 1)

		cursor.set(next)
		onPoint(i, next)
	}

	const pan = usePanGesture({
		enabled: width > 0,
		minDistance: 0,
		shouldCancelWhenOutside: false,
		onBegin: (event) => {
			pinching.set(false)
			active.set(false)
			snapped.set(false)
			let target = -1
			let nearest = 17

			if (event.y < 40) {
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

			join.set(target)
			const at = left + (event.x / width) * span

			const point = committed.get()

			const grab =
				(Math.abs(at - point) * width) / span < 22 && event.y > HEIGHT - 20

			original.set(target > 0 ? ranges[target].startMs : grab ? point : at)
			cursor.set(original.get())
			scheduleOnRN(onStart)
		},
		onActivate: () => {
			active.set(true)
			scheduleOnRN(Haptics.performHaptics, Haptics.AndroidHaptics.Drag_Start)
		},
		onUpdate: (event) => {
			if (event.numberOfPointers > 1) {
				pinching.set(true)

				return
			}

			if (!pinching.get())
				update(original.get() + (event.translationX / width) * span)
		},
		onFinalize: (event) => {
			if (pinching.get() || (event.canceled && active.get()))
				cursor.set(committed.get())
			else scheduleOnRN(finish, join.get(), Math.round(cursor.get()))
			join.set(-1)
			active.set(false)
		},
	})

	const gesture = useSimultaneousGestures(pan, pinch)

	const time = useAnimatedProps(() => ({
		text: formatTimestamp(clamp(Math.round(cursor.get()), 0, duration)),
	}))

	const thumb = useAnimatedStyle(() => ({
		opacity: join.get() > 0 ? 0 : 1,
		transform: [
			{ translateX: clamp(((cursor.get() - left) / span) * width, 0, width) },
		],
	}))

	const knob = useAnimatedStyle(() => ({
		transform: [
			{
				translateX:
					clamp(
						((cursor.get() - left) / span) * width,
						handle / 2,
						width - handle / 2,
					) -
					((cursor.get() - left) / span) * width,
			},
			{ scale: active.get() ? 1.1 : 1 },
		],
	}))

	const preview = useAnimatedStyle(() => ({
		opacity:
			!previewActive || previewMs.get() < left || previewMs.get() > left + span
				? 0
				: 1,
		transform: [{ translateX: ((previewMs.get() - left) / span) * width }],
	}))

	const scaled = useAnimatedStyle(() => ({
		transform: [{ scaleX: pinchScale.get() }],
	}))

	const highlight = useAnimatedProps(() => {
		const range = ranges[selectedIndex.get()]

		if (!range) return { x: 0, width: 0 }
		const x = clamp(((range.startMs - left) * width) / span, 0, width)
		const end = clamp(((range.endMs - left) * width) / span, 0, width)

		return { x, width: end - x }
	})

	const bands = useMemo(() => {
		const paths = ['', '']
		const handles: { x: number; right: number }[] = []
		let last = -30

		for (const [i, range] of ranges.entries()) {
			if (range.endMs <= left || range.startMs >= left + span) continue
			const a = clamp(((range.startMs - left) * width) / span, 0, width)
			const b = clamp(((range.endMs - left) * width) / span, 0, width)
			paths[i % 2] += 'M' + a + ' 0H' + b + 'V' + HEIGHT + 'H' + a + 'Z'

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

		return { paths, handles, overlay }
	}, [ranges, overlaps, left, span, width])

	return (
		<View>
			<View style={styles.row}>
				<IconButton
					icon='minus'
					size={19}
					accessibilityLabel='缩小波形'
					disabled={zoom <= 1}
					onPress={() => zoomAt(Math.max(1, zoom / 2))}
				/>
				<TimeButton
					positionStore={positionStore}
					onEditTime={onEditTime}
				>
					<AnimateableText
						animatedProps={time}
						style={{
							fontSize: 21,
							color: colors.primary,
							fontWeight: '600',
							fontVariant: ['tabular-nums'],
						}}
					/>
					<Icon
						source='pencil-outline'
						size={16}
						color={colors.primary}
					/>
				</TimeButton>
				<IconButton
					icon='plus'
					size={19}
					accessibilityLabel='放大波形'
					disabled={zoom >= MAX_ZOOM}
					onPress={() => zoomAt(Math.min(MAX_ZOOM, zoom * 2))}
				/>
			</View>
			<GestureDetector gesture={gesture}>
				<View
					testID='cut-waveform'
					onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
					style={{ height: HEIGHT + handle / 2 }}
				>
					<View
						pointerEvents='none'
						style={StyleSheet.absoluteFill}
					>
						<View
							style={{ height: HEIGHT, borderRadius: 12, overflow: 'hidden' }}
						>
							<Animated.View style={scaled}>
								{width > 0 && (
									<Svg
										height={HEIGHT}
										width={width}
									>
										{bands.paths.map((d, i) =>
											d ? (
												<Path
													key={['even', 'odd'][i]}
													d={d}
													fill={
														i === 0
															? colors.surfaceVariant
															: colors.tertiaryContainer
													}
												/>
											) : null,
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
										{path ? (
											<Path
												d={path}
												stroke={colors.primary}
												strokeWidth={2}
												strokeLinecap='round'
											/>
										) : null}
									</Svg>
								)}
								{bands.handles.map(({ x, right }) => (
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
							style={[styles.line, { backgroundColor: colors.primary }, thumb]}
						>
							<Animated.View
								style={[
									styles.knob,
									{
										backgroundColor: colors.primary,
										borderColor: colors.surface,
									},
									knob,
								]}
							>
								<Icon
									source='content-cut'
									size={19}
									color={colors.onPrimary}
								/>
							</Animated.View>
						</Animated.View>
					</View>
				</View>
			</GestureDetector>
			<View style={styles.row}>
				<Text variant='labelSmall'>
					{formatDurationToHHMMSS(Math.floor(left / 1000))}
				</Text>
				<Text
					variant='labelSmall'
					style={{ color: colors.onSurfaceVariant }}
				>
					{loading ??
						(zoom > 1
							? Math.round(zoom * 10) / 10 + '× · 双指缩放'
							: '拖动剪刀或波形选择切分位置')}
				</Text>
				<Text variant='labelSmall'>
					{formatDurationToHHMMSS(Math.floor((left + span) / 1000))}
				</Text>
			</View>
			{bands.overlay ? (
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
	time: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
	line: { position: 'absolute', width: 2, top: 0, height: HEIGHT, left: -1 },
	grip: {
		alignItems: 'center',
		justifyContent: 'center',
		width: 18,
		height: 24,
		borderBottomLeftRadius: 6,
		borderBottomRightRadius: 6,
		left: -8,
	},
	knob: {
		position: 'absolute',
		top: HEIGHT - handle / 2,
		left: 1 - handle / 2,
		width: handle,
		height: handle,
		borderRadius: handle / 2,
		borderWidth: 2,
		alignItems: 'center',
		justifyContent: 'center',
	},
})
