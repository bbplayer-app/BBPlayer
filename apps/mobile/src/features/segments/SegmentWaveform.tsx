import { useMemo, useRef, useState } from 'react'
import { type GestureResponderEvent, StyleSheet, View } from 'react-native'
import {
	ActivityIndicator,
	Button,
	IconButton,
	Text,
	useTheme,
} from 'react-native-paper'
import Svg, { Path } from 'react-native-svg'

import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import type { Track } from '@/types/core/media'
import { formatDurationToHHMMSS } from '@/utils/time'

import CutTimeline, { type CutControls } from './CutTimeline'
import { getSource, loadWaveform, type WaveformProgress } from './waveform'
import {
	HEIGHT,
	MAX_ZOOM,
	clamp,
	snapBoundary,
	waveformPath,
} from './waveformGeometry'

interface Props {
	cuts?: CutControls
	track: Track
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
	target: 'start' | 'end' | 'timeline'
	x: number
	offset: number
	start: number
	end: number
	moved: boolean
	pending?: { startMs: number; endMs: number }
}

export default function SegmentWaveform(props: Props) {
	const key = props.track.playbackRange?.sourceKey ?? props.track.uniqueKey

	return (
		<Timeline
			key={key}
			{...props}
		/>
	)
}

function Timeline({
	cuts,
	track,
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
	const [bounds, setBounds] = useState<{ startMs: number; endMs: number }>()
	const startMs = bounds?.startMs ?? savedStart
	const endMs = bounds?.endMs ?? savedEnd
	const drag = useRef<Drag | null>(null)
	const duration = Math.max(1, Math.round(durationMs))
	const source = getSource(track)
	const [progress, setProgress] = useState<WaveformProgress>()

	// Progress only updates the local display and does not identify the audio.
	// oxlint-disable-next-line @tanstack/query/exhaustive-deps
	const waveform = useTracedQuery({
		span: { name: 'segments.waveform' },
		queryKey: [
			'segmentWaveform',
			track.playbackRange?.sourceKey ?? track.uniqueKey,
			source,
			duration,
		],
		enabled: durationMs > 0,
		queryFn: ({ signal }) =>
			loadWaveform(source, duration, signal, setProgress),
		staleTime: Infinity,
		networkMode: 'always',
		retry: false,
	})

	const peaks =
		waveform.data ?? (waveform.isFetching ? progress?.peaks : undefined)

	const maximum = useMemo(
		() => peaks?.reduce((value, peak) => Math.max(value, peak), 0.001) ?? 1,
		[peaks],
	)

	const showRange = !cuts

	const path = useMemo(
		() =>
			showRange && peaks && width > 0
				? waveformPath(peaks, maximum, width, offset, zoom)
				: '',
		[showRange, peaks, maximum, width, offset, zoom],
	)

	const span = duration / zoom
	const left = offset * duration
	const x = (ms: number) => ((ms - left) / span) * width

	const a = x(startMs)
	const b = x(endMs)
	const head = x(positionMs)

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

		if (nearStart && nearEnd) {
			target = event.nativeEvent.locationY < HEIGHT / 2 ? 'start' : 'end'
		} else if (nearStart) {
			target = 'start'
		} else if (nearEnd) {
			target = 'end'
		}

		drag.current = {
			target,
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

		const snap = (value: number) =>
			snapBoundary(
				Math.round(value),
				waveform.data,
				duration,
				Math.min(150, (6 * span) / width),
			)

		if (active.target === 'start') {
			active.pending = {
				startMs: clamp(snap(active.start + delta), minStartMs, active.end - 1),
				endMs: active.end,
			}
			setBounds(active.pending)
		} else if (active.target === 'end') {
			active.pending = {
				startMs: active.start,
				endMs: clamp(snap(active.end + delta), active.start + 1, maxEndMs),
			}
			setBounds(active.pending)
		} else if (zoom > 1) {
			setOffset(clamp(active.offset - delta / duration, 0, 1 - 1 / zoom))
		}
	}

	function release(event: GestureResponderEvent) {
		const active = drag.current
		drag.current = null

		setBounds(undefined)

		if (!active || active.pinch || !width) return

		if (active.pending) {
			onChange(active.pending.startMs, active.pending.endMs)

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
			<>
				<CutTimeline
					{...cuts}
					peaks={peaks}
					maximum={maximum}
					duration={duration}
					loading={
						waveform.isFetching && !waveform.data
							? (progress?.label ?? '正在读取音轨')
							: undefined
					}
				/>
				{waveform.isError && (
					<Button onPress={() => void waveform.refetch()}>
						波形加载失败，点击重试
					</Button>
				)}
			</>
		)

	return (
		<View>
			<View
				style={[styles.timeline, { backgroundColor: colors.surfaceVariant }]}
				onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
				onStartShouldSetResponder={() => durationMs > 0 && width > 0}
				onResponderGrant={begin}
				onResponderMove={move}
				onResponderRelease={release}
				onResponderTerminationRequest={() => false}
				onResponderTerminate={() => {
					setBounds(undefined)
					drag.current = null
				}}
			>
				<View
					pointerEvents='none'
					style={StyleSheet.absoluteFill}
				>
					{path && width > 0 ? (
						<Svg
							width={width}
							height={HEIGHT}
						>
							<Path
								d={path}
								stroke={colors.primary}
								strokeWidth={2}
								strokeLinecap='round'
							/>
						</Svg>
					) : null}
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
												clamp(point - 10, 0, width - 20) -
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
						/>
					)}
					{waveform.isFetching && !waveform.data && (
						<View style={[styles.status, { backgroundColor: colors.surface }]}>
							{!peaks && <ActivityIndicator size='small' />}
							<Text variant='labelMedium'>
								{progress?.label ?? '正在读取音轨'}
							</Text>
						</View>
					)}
				</View>
			</View>
			<View style={styles.controls}>
				<Text variant='labelMedium'>
					{formatDurationToHHMMSS(Math.floor(left / 1000))}
				</Text>
				<IconButton
					icon='minus'
					accessibilityLabel='缩小波形'
					disabled={zoom === 1}
					onPress={() => changeZoom(Math.max(1, zoom / 2))}
				/>
				<Text variant='labelLarge'>{Math.round(zoom * 10) / 10}×</Text>
				<IconButton
					icon='plus'
					accessibilityLabel='放大波形'
					disabled={zoom === MAX_ZOOM}
					onPress={() => changeZoom(Math.min(MAX_ZOOM, zoom * 2))}
				/>
				<Text variant='labelMedium'>
					{formatDurationToHHMMSS(Math.floor((left + span) / 1000))}
				</Text>
			</View>
			{waveform.isError && (
				<Button onPress={() => void waveform.refetch()}>
					{waveform.error.message === '波形加载超时'
						? '波形加载超时'
						: '波形加载失败'}
					，点击重试
				</Button>
			)}
		</View>
	)
}

const styles = StyleSheet.create({
	status: {
		position: 'absolute',
		bottom: 4,
		alignSelf: 'center',
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		paddingHorizontal: 10,
		paddingVertical: 4,
		borderRadius: 14,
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
		width: 20,
		height: 22,
		borderRadius: 4,
	},
})
