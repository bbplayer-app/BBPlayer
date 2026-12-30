import { useRef, useState } from 'react'
import { View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { Button, Text, TextInput, useTheme } from 'react-native-paper'
import { useSharedValue, type SharedValue } from 'react-native-reanimated'
import { createStore, useStore } from 'zustand'

import CutTimeline from './CutTimeline'
import SegmentSheet from './SegmentSheet'
import {
	formatTimestamp,
	readTimeInput,
	describeDuration,
	type SegmentRange,
} from './timeline'
import type { PreviewStatus } from './useSegmentPreview'

interface Props {
	previous: SegmentRange
	next: SegmentRange
	duration: number
	previewMs: SharedValue<number>
	auto: boolean
	toggleAuto: () => void
	stop: () => void
	sample: (point: number, until?: number) => void
	status: PreviewStatus
	preview: (range: SegmentRange, next?: SegmentRange) => void
	close: () => void
	apply: (end: number, start: number) => void
}

export default function BoundaryEditor({
	previous,
	next,
	duration,
	previewMs,
	auto,
	toggleAuto,
	stop,
	sample,
	status,
	preview,
	close,
	apply,
}: Props) {
	const { colors } = useTheme()
	const playing = useStore(status, (state) => state.active)

	const joining = useStore(
		status,
		(state) => state.active && state.kind === 'transition',
	)

	const loading = useStore(status, (state) => state.loading)
	const [edge, setEdge] = useState(1)
	const [endMs, setEnd] = useState(previous.endMs)
	const [startMs, setStart] = useState(next.startMs)
	const [linked, setLinked] = useState(previous.endMs === next.startMs)
	const [input, setInput] = useState<string>()
	const separate = useRef({ endMs, startMs })

	const [cursor] = useState(() =>
		createStore(() => ({ index: 1, point: next.startMs })),
	)

	const selected = useSharedValue(1)

	const [focus] = useState(() => ({
		startMs: Math.min(previous.startMs, next.startMs),
		endMs: Math.max(previous.endMs, next.endMs),
	}))

	const result = useRef<SegmentRange | undefined>(undefined)
	const gap = startMs - endMs
	const outro = { startMs: Math.max(previous.startMs, endMs - 3000), endMs }
	const intro = { startMs, endMs: Math.min(next.endMs, startMs + 3000) }
	const overlapStart = Math.max(startMs, previous.startMs)
	const overlapEnd = Math.min(endMs, next.endMs)

	const limits = {
		startMs: linked || edge === 0 ? previous.startMs + 1 : 0,
		endMs: linked || edge === 1 ? next.endMs - 1 : duration,
	}

	function choose(index: number) {
		stop()
		setInput(undefined)
		setEdge(index)
		selected.set(index)
		cursor.setState({ index, point: index === 0 ? endMs : startMs })
	}

	function change(point: number) {
		stop()
		setInput(undefined)

		if (linked || edge === 0) setEnd(point)

		if (linked || edge === 1) setStart(point)
		cursor.setState({ point })
	}

	const current = edge === 0 ? endMs : startMs
	const typed = input === undefined ? current : readTimeInput(input, current)
	const valid = typed >= limits.startMs && typed <= limits.endMs

	return (
		<SegmentSheet
			title='调整切点'
			onDone={(dismiss) => {
				if (!valid) return
				result.current = {
					endMs: linked || edge === 0 ? typed : endMs,
					startMs: linked || edge === 1 ? typed : startMs,
				}
				dismiss()
			}}
			onClose={() => {
				close()

				if (result.current) apply(result.current.endMs, result.current.startMs)
			}}
		>
			{() => (
				<>
					<View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
						{['上一首结束', '下一首开始'].map((label, i) => (
							<Button
								key={label}
								compact
								style={{ flex: 1 }}
								mode={edge === i ? 'contained-tonal' : 'outlined'}
								accessibilityState={{ selected: edge === i }}
								onPress={() => choose(i)}
							>
								{label}
							</Button>
						))}
					</View>
					<View
						style={{
							flexDirection: 'row',
							alignItems: 'center',
							justifyContent: 'space-between',
						}}
					>
						<Text style={{ color: colors.onSurfaceVariant }}>
							{gap > 0
								? '已跳过 ' + describeDuration(gap)
								: overlapEnd > overlapStart
									? '重叠 ' + describeDuration(overlapEnd - overlapStart)
									: gap === 0
										? '两首歌首尾相接'
										: '下一首排在上一首之前'}
						</Text>
						<Button
							compact
							icon={linked ? 'link' : 'link-off'}
							disabled={previous.startMs + 1 >= next.endMs}
							onPress={() => {
								stop()
								setInput(undefined)

								if (linked) {
									const saved = separate.current

									if (saved.endMs !== saved.startMs) {
										setEnd(saved.endMs)
										setStart(saved.startMs)
										cursor.setState({
											point: edge === 0 ? saved.endMs : saved.startMs,
										})
									}
								} else {
									separate.current = { endMs, startMs }

									const point = Math.max(
										previous.startMs + 1,
										Math.min(next.endMs - 1, current),
									)

									setStart(point)
									setEnd(point)
									cursor.setState({ point })
								}

								setLinked(!linked)
							}}
						>
							{linked ? '分开调整' : '合为一个切点'}
						</Button>
					</View>
					{input !== undefined && (
						<TextInput
							autoFocus
							selectTextOnFocus
							mode='outlined'
							style={{ backgroundColor: colors.elevation.level1 }}
							label={edge === 0 ? '上一首结束' : '下一首开始'}
							value={input}
							error={!valid}
							onChangeText={setInput}
							onSubmitEditing={() => {
								if (valid) change(typed)
							}}
							onBlur={() => {
								if (valid) change(typed)
							}}
						/>
					)}
					<GestureHandlerRootView style={{ flex: 0 }}>
						<CutTimeline
							duration={duration}
							pieces={[
								{ ...previous, endMs },
								{ ...next, startMs },
							]}
							gaps={gap > 0 ? [{ startMs: endMs, endMs: startMs }] : []}
							overlaps={
								overlapEnd > overlapStart
									? [{ startMs: overlapStart, endMs: overlapEnd }]
									: []
							}
							positionStore={cursor}
							selectedIndex={selected}
							focus={focus}
							previewMs={previewMs}
							limits={limits}
							auto={auto}
							onToggleAuto={toggleAuto}
							onStart={stop}
							onEditTime={() => setInput(formatTimestamp(current))}
							onPoint={(_, point) => {
								change(point)

								if (!auto) return

								if (edge === 0)
									sample(Math.max(previous.startMs, point - 3000), point)
								else sample(point, Math.min(point + 3000, next.endMs))
							}}
						/>
					</GestureHandlerRootView>
					<Button
						mode='contained-tonal'
						disabled={joining || (!playing && !valid)}
						loading={!joining && loading}
						icon={playing && !joining ? 'stop' : 'play'}
						onPress={() =>
							playing ? stop() : preview(edge === 0 ? outro : intro)
						}
					>
						{playing && !joining
							? '停止试听'
							: edge === 0
								? '试听上一首结尾'
								: '试听下一首开头'}
					</Button>
					{gap > 0 && (
						<Button
							disabled={!joining && (playing || !valid)}
							loading={joining && loading}
							icon={joining ? 'stop' : 'play'}
							onPress={() => (joining ? stop() : preview(outro, intro))}
						>
							{joining ? '停止试听' : '试听跳过后的效果'}
						</Button>
					)}
				</>
			)}
		</SegmentSheet>
	)
}
