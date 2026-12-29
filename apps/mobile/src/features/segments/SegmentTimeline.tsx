import { useMemo, useRef, useState } from 'react'
import { type GestureResponderEvent, StyleSheet, View } from 'react-native'
import { IconButton, Text, useTheme } from 'react-native-paper'
import Svg, { Path, Text as SvgText } from 'react-native-svg'

import { formatDurationToHHMMSS } from '@/utils/time'

import CutTimeline, { type CutControls } from './CutTimeline'
import { MAX_ZOOM, clamp } from './timelineGeometry'

const HEIGHT = 84

interface Props {
	cuts?: CutControls
	durationMs: number
	positionMs: number
	startMs: number
	endMs: number
	onSeek: (ms: number) => void
	minStartMs: number
	maxEndMs: number
	onChange: (startMs: number, endMs: number) => void
}

interface Drag {
	pinch?: { distance: number; zoom: number; anchor: number }
	target: 'start' | 'end' | 'timeline' | 'head'
	head: number
	x: number
	offset: number
	start: number
	end: number
	moved: boolean
	pending?: { startMs: number; endMs: number }
}

function timeRuler(width: number, left: number, span: number, color: string) {
	const target = span / Math.max(1, Math.floor(width / 88))

	const step =
		[
			100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000,
			300000, 600000, 900000, 1800000, 3600000,
		].find((value) => value >= target) ?? Math.ceil(target / 3600000) * 3600000

	const minor = step / 5
	let ticks = ''
	const labels = []

	for (let i = Math.ceil(left / minor); i * minor <= left + span; i++) {
		const ms = i * minor
		const x = ((ms - left) / span) * width
		const major = i % 5 === 0
		ticks += `M${x} 30v${major ? -15 : -6}`

		if (!major || x < 38 || width - x < 38) continue
		const fraction = step < 1000 ? '.' + Math.floor((ms % 1000) / 100) : ''
		labels.push(
			<SvgText
				key={ms}
				x={x}
				y={65}
				textAnchor='middle'
				fill={color}
				fontSize={12}
			>
				{formatDurationToHHMMSS(ms / 1000) + fraction}
			</SvgText>,
		)
	}

	return (
		<Svg
			width={width}
			height={HEIGHT}
		>
			<Path
				d={ticks}
				stroke={color}
				strokeWidth={1.5}
			/>
			{labels}
		</Svg>
	)
}

export default function SegmentTimeline({
	cuts,
	durationMs,
	positionMs,
	startMs: savedStart,
	endMs: savedEnd,
	minStartMs,
	maxEndMs,
	onChange,
	onSeek,
}: Props) {
	const { colors } = useTheme()
	const [width, setWidth] = useState(0)
	const [zoom, setZoom] = useState(1)
	const [offset, setOffset] = useState(0)
	const [dragPosition, setDragPosition] = useState<number>()
	const [bounds, setBounds] = useState<{ startMs: number; endMs: number }>()
	const startMs = bounds?.startMs ?? savedStart
	const endMs = bounds?.endMs ?? savedEnd
	const drag = useRef<Drag | null>(null)
	const duration = Math.max(1, Math.round(durationMs))
	const showRange = !cuts

	const span = duration / zoom
	const left = offset * duration
	const x = (ms: number) => ((ms - left) / span) * width

	const a = x(startMs)
	const b = x(endMs)
	const head = x(dragPosition ?? positionMs)

	const ruler = useMemo(
		() =>
			showRange && width > 0
				? timeRuler(width, left, span, colors.onSurfaceVariant)
				: null,
		[showRange, width, left, span, colors.onSurfaceVariant],
	)

	function changeZoom(next: number) {
		const focus = head >= 0 && head <= width ? positionMs : left + span / 2
		setOffset(clamp(focus / duration - 0.5 / next, 0, 1 - 1 / next))
		setZoom(next)
	}

	function begin(event: GestureResponderEvent) {
		const touch = event.nativeEvent.locationX
		const distanceA = Math.abs(touch - a)
		const distanceB = Math.abs(touch - b)
		let target: Drag['target'] = 'timeline'
		const nearStart = a >= 0 && a <= width && distanceA <= 22
		const nearEnd = b >= 0 && b <= width && distanceB <= 22

		const onHead =
			Math.abs(touch - head) <= 15 &&
			Math.abs(event.nativeEvent.locationY - 41) <= 14

		if (onHead) {
			target = 'head'
		} else if (nearStart && nearEnd) {
			target = event.nativeEvent.locationY < HEIGHT / 2 ? 'start' : 'end'
		} else if (nearStart) {
			target = 'start'
		} else if (nearEnd) {
			target = 'end'
		}

		drag.current = {
			target,
			head: positionMs,
			x: touch,
			offset,
			start: startMs,
			end: endMs,
			moved: false,
		}
	}

	function move(event: GestureResponderEvent) {
		const active = drag.current

		if (!active || !width) return
		const [first, second] = event.nativeEvent.touches

		if (first && second) {
			setDragPosition(undefined)

			const distance = Math.max(
				1,
				Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY),
			)

			const center = (first.locationX + second.locationX) / (2 * width)
			active.pinch ??= { distance, zoom, anchor: offset + center / zoom }

			const next = clamp(
				(active.pinch.zoom * distance) / active.pinch.distance,
				1,
				MAX_ZOOM,
			)

			setOffset(clamp(active.pinch.anchor - center / next, 0, 1 - 1 / next))
			setZoom(next)

			return
		}

		if (active.pinch) return
		const dx = event.nativeEvent.locationX - active.x

		if (!active.moved && Math.abs(dx) < 3) return
		active.moved = true
		const delta = (dx / width) * span

		if (active.target === 'start') {
			active.pending = {
				startMs: clamp(
					Math.round(active.start + delta),
					minStartMs,
					active.end - 1,
				),
				endMs: active.end,
			}
			setBounds(active.pending)
		} else if (active.target === 'end') {
			active.pending = {
				startMs: active.start,
				endMs: clamp(
					Math.round(active.end + delta),
					active.start + 1,
					maxEndMs,
				),
			}
			setBounds(active.pending)
		} else if (active.target === 'head') {
			setDragPosition(clamp(Math.round(active.head + delta), 0, duration))
		} else if (zoom > 1) {
			setOffset(clamp(active.offset - delta / duration, 0, 1 - 1 / zoom))
		} else {
			setDragPosition(
				clamp(
					Math.round((event.nativeEvent.locationX / width) * duration),
					0,
					duration,
				),
			)
		}
	}

	function release(event: GestureResponderEvent) {
		const active = drag.current
		drag.current = null

		setBounds(undefined)
		setDragPosition(undefined)

		if (!active || active.pinch || !width) return

		if (active.pending) {
			onChange(active.pending.startMs, active.pending.endMs)

			return
		}

		if (active.target === 'head') {
			const delta = ((event.nativeEvent.locationX - active.x) / width) * span

			if (active.moved)
				onSeek(clamp(Math.round(active.head + delta), 0, duration))

			return
		}

		if (!active.moved || (active.target === 'timeline' && zoom === 1)) {
			onSeek(
				clamp(
					Math.round(left + (event.nativeEvent.locationX / width) * span),
					0,
					duration,
				),
			)
		}
	}

	if (cuts)
		return (
			<CutTimeline
				{...cuts}
				duration={duration}
			/>
		)

	return (
		<View>
			<View
				testID='segment-range'
				accessibilityLabel='拖动圆点定位，拖动 A 和 B 调整范围'
				style={[styles.timeline, { backgroundColor: colors.elevation.level1 }]}
				onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
				onStartShouldSetResponder={() => durationMs > 0 && width > 0}
				onResponderGrant={begin}
				onResponderMove={move}
				onResponderRelease={release}
				onResponderTerminationRequest={() => false}
				onResponderTerminate={() => {
					setBounds(undefined)
					setDragPosition(undefined)
					drag.current = null
				}}
			>
				<View
					pointerEvents='none'
					style={StyleSheet.absoluteFill}
				>
					<View
						style={[styles.rail, { backgroundColor: colors.outlineVariant }]}
					/>
					<View
						style={[
							styles.rail,
							{
								left: clamp(a, 0, width),
								width: clamp(b, 0, width) - clamp(a, 0, width),
								backgroundColor: colors.primary,
							},
						]}
					/>
					{ruler}
					<View
						style={[
							styles.mask,
							{
								left: 0,
								width: clamp(a, 0, width),
								backgroundColor: colors.surface,
							},
						]}
					/>
					<View
						style={[
							styles.mask,
							{
								right: 0,
								width: clamp(width - b, 0, width),
								backgroundColor: colors.surface,
							},
						]}
					/>
					{[a, b].map((point, index) =>
						point >= 0 && point <= width ? (
							<View
								key={index === 0 ? 'A' : 'B'}
								style={[
									styles.line,
									{
										left: clamp(point - 1, 0, width - 2),
										backgroundColor: colors.primary,
									},
								]}
							>
								<View
									style={[
										styles.handle,
										{
											backgroundColor: colors.primary,
											left:
												clamp(point - 11, 0, width - 22) -
												clamp(point - 1, 0, width - 2),
										},
										index === 0 ? { top: 0 } : { bottom: 0 },
									]}
								>
									<Text
										variant='labelSmall'
										style={{ color: colors.onPrimary }}
									>
										{index === 0 ? 'A' : 'B'}
									</Text>
								</View>
							</View>
						) : null,
					)}
					{head >= 0 && head <= width && (
						<View
							style={[
								styles.line,
								{
									left: clamp(head - 1, 0, width - 2),
									backgroundColor: colors.tertiary,
								},
							]}
						>
							<View
								style={{
									top: 33,
									left:
										clamp(head - 8, 0, width - 16) -
										clamp(head - 1, 0, width - 2),
									width: 16,
									height: 16,
									borderRadius: 8,
									borderWidth: 2,
									borderColor: colors.surface,
									backgroundColor: colors.tertiary,
								}}
							/>
						</View>
					)}
				</View>
			</View>
			<View style={styles.controls}>
				<Text variant='labelMedium'>
					{formatDurationToHHMMSS(Math.floor(left / 1000))}
				</Text>
				<IconButton
					icon='magnify-minus-outline'
					accessibilityLabel='缩小时间轴'
					disabled={zoom === 1}
					onPress={() => changeZoom(Math.max(1, zoom / 2))}
				/>
				<Text variant='labelLarge'>{Math.round(zoom * 10) / 10}×</Text>
				<IconButton
					icon='magnify-plus-outline'
					accessibilityLabel='放大时间轴'
					disabled={zoom === MAX_ZOOM}
					onPress={() => changeZoom(Math.min(MAX_ZOOM, zoom * 2))}
				/>
				<Text variant='labelMedium'>
					{formatDurationToHHMMSS(Math.floor((left + span) / 1000))}
				</Text>
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	rail: {
		position: 'absolute',
		top: 36,
		height: 10,
		borderRadius: 5,
		left: 0,
		right: 0,
	},
	timeline: { height: HEIGHT, overflow: 'hidden', borderRadius: 8 },
	controls: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
	},
	mask: { position: 'absolute', top: 0, bottom: 0, opacity: 0.74 },
	line: { position: 'absolute', top: 0, bottom: 0, width: 2 },
	handle: {
		position: 'absolute',
		alignItems: 'center',
		justifyContent: 'center',
		width: 22,
		height: 22,
		borderRadius: 8,
	},
})
