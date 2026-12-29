import { useFocusEffect, useRouter } from 'expo-router'
import {
	memo,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type RefObject,
} from 'react'
import { FlatList, Pressable, StyleSheet, View } from 'react-native'
import Swipeable from 'react-native-gesture-handler/ReanimatedSwipeable'
import {
	Appbar,
	Button,
	Icon,
	IconButton,
	Dialog,
	Portal,
	SegmentedButtons,
	Text,
	TextInput,
	useTheme,
} from 'react-native-paper'
import Animated, {
	type SharedValue,
	useAnimatedStyle,
	useSharedValue,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { createStore, useStore } from 'zustand'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import UniversalCheckbox from '@/components/common/UniversalCheckbox'
import UniversalSwitch from '@/components/common/UniversalSwitch'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { openModal } from '@/hooks/stores/useModalStore'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import type { Track } from '@/types/core/media'
import toast from '@/utils/toast'

import BoundaryEditor from './BoundaryEditor'
import PieceEditor from './PieceEditor'
import SegmentImport from './SegmentImport'
import SegmentTimeline from './SegmentTimeline'
import { createSegments, saveRange } from './storage'
import {
	adjustRange,
	findOverlaps,
	formatTimestamp,
	readTimeInput,
	describeDuration,
	type SegmentRange,
} from './timeline'
import { useCuts, type CutCursor, type Piece } from './useCuts'
import { readDraft, useSegmentDraft } from './useSegmentDraft'
import { useSegmentPreview, type PreviewStatus } from './useSegmentPreview'

function TimeDialog({
	range,
	initial,
	dismiss,
	locate,
}: {
	range: SegmentRange
	initial: number
	dismiss: () => void
	locate: (ms: number) => void
}) {
	const { colors } = useTheme()
	const [text, setText] = useState(formatTimestamp(initial))
	const point = readTimeInput(text, initial)
	const valid = point >= range.startMs && point <= range.endMs

	function submit() {
		if (!valid) return
		dismiss()
		locate(point)
	}

	return (
		<Portal>
			<Dialog
				style={{ backgroundColor: colors.surface }}
				visible
				onDismiss={dismiss}
			>
				<Dialog.Title>定位时间</Dialog.Title>
				<Dialog.Content style={styles.stack}>
					<TextInput
						mode='outlined'
						style={{ backgroundColor: colors.surface }}
						label='时间（分:秒）'
						onSubmitEditing={submit}
						value={text}
						onChangeText={setText}
						autoFocus
						selectTextOnFocus
					/>
					{!valid && (
						<Text>
							请输入 {formatTimestamp(range.startMs)} 和{' '}
							{formatTimestamp(range.endMs)} 之间的时间，例如 01:20
						</Text>
					)}
				</Dialog.Content>
				<Dialog.Actions>
					<Button onPress={dismiss}>取消</Button>
					<Button
						disabled={!valid}
						onPress={submit}
					>
						定位
					</Button>
				</Dialog.Actions>
			</Dialog>
		</Portal>
	)
}

function RangeDialog({
	range,
	dismiss,
	apply,
}: {
	range: SegmentRange
	dismiss: () => void
	apply: (start: number, end: number) => boolean
}) {
	const { colors } = useTheme()
	const [start, setStart] = useState(formatTimestamp(range.startMs))
	const [end, setEnd] = useState(formatTimestamp(range.endMs))
	const [error, setError] = useState(false)

	return (
		<Portal>
			<Dialog
				style={{ backgroundColor: colors.surface }}
				visible
				onDismiss={dismiss}
			>
				<Dialog.Title>调整时间</Dialog.Title>
				<Dialog.Content style={styles.stack}>
					<TextInput
						mode='outlined'
						style={{ backgroundColor: colors.surface }}
						label='A · 起点'
						value={start}
						onChangeText={setStart}
						autoFocus
					/>
					<TextInput
						mode='outlined'
						style={{ backgroundColor: colors.surface }}
						label='B · 终点'
						value={end}
						onChangeText={setEnd}
					/>
					<Text>
						{error
							? '请检查时间格式、先后顺序和相邻片段范围'
							: '格式 01:23.4 或 1:02:03'}
					</Text>
				</Dialog.Content>
				<Dialog.Actions>
					<Button onPress={dismiss}>取消</Button>
					<Button
						onPress={() => {
							if (
								apply(
									readTimeInput(start, range.startMs),
									readTimeInput(end, range.endMs),
								)
							)
								dismiss()
							else setError(true)
						}}
					>
						确定
					</Button>
				</Dialog.Actions>
			</Dialog>
		</Portal>
	)
}

function PlaybackButton({
	status,
	onPress,
}: {
	status: PreviewStatus
	onPress: () => void
}) {
	const active = useStore(status, (state) => state.active)

	const loading = useStore(
		status,
		(state) => state.loading && state.kind !== 'piece',
	)

	const { colors } = useTheme()

	return (
		<IconButton
			mode='contained'
			size={28}
			loading={loading}
			iconColor={colors.onPrimary}
			containerColor={colors.primary}
			icon={active ? 'stop' : 'play'}
			accessibilityLabel={
				loading ? '试听加载中，点击停止' : active ? '停止试听' : '从此播放'
			}
			onPress={onPress}
		/>
	)
}

interface Removal extends SegmentRange {
	anchor: number
	cursor: CutCursor
}

function RemovalActions({
	switchEdge,
	removal,
	cancel,
	confirm,
}: {
	removal: Removal
	switchEdge: () => void
	cancel: () => void
	confirm: () => void
}) {
	const point = useStore(removal.cursor, (state) => state.point)
	const start = Math.min(removal.anchor, point)
	const end = Math.max(removal.anchor, point)
	const length = end - start

	return (
		<View style={styles.stack}>
			<View style={styles.row}>
				{['起点', '终点'].map((label, i) => {
					const active = i === (point < removal.anchor ? 0 : 1)

					return (
						<Button
							key={label}
							mode={active ? 'contained-tonal' : 'outlined'}
							compact
							style={{ flex: 1 }}
							accessibilityState={{ selected: active }}
							onPress={() => {
								if (!active) switchEdge()
							}}
						>
							{label} {formatTimestamp(i === 0 ? start : end)}
						</Button>
					)
				})}
			</View>
			<View style={styles.row}>
				<Button onPress={cancel}>取消</Button>
				<Button
					mode='contained'
					style={{ flex: 1 }}
					disabled={!length}
					onPress={confirm}
				>
					{length ? '确认去掉 ' + describeDuration(length) : '确认去掉'}
				</Button>
			</View>
		</View>
	)
}

interface RowActions {
	undo: () => void
	listen: (index: number) => void
	join: (index: number) => void
	remove: (index: number) => void
	toggle: (index: number) => void
	locate: (index: number) => void
	edit: (index: number) => void
}

const PieceRow = memo(function PieceRow({
	item,
	i,
	selectedIndex,
	overlaps,
	gap,
	canRemove,
	playing,
	status,
	actions,
}: {
	item: Piece
	i: number
	selectedIndex: SharedValue<number>
	overlaps: boolean
	gap?: number
	canRemove: boolean
	playing: boolean
	status: PreviewStatus
	actions: RefObject<RowActions>
}) {
	const { colors } = useTheme()

	const [swiped, setSwiped] = useState(false)
	const loading = useStore(status, (state) => playing && state.loading)

	const highlight = useAnimatedStyle(() => ({
		backgroundColor:
			selectedIndex.get() === i
				? colors.primaryContainer
				: colors.surfaceVariant,
	}))

	return (
		<>
			{gap !== undefined && (
				<Pressable
					accessibilityRole='button'
					accessibilityHint='调整相邻两首的起止时间'
					style={[styles.row, { minHeight: 44, paddingHorizontal: 12 }]}
					onPress={() => actions.current.join(i)}
				>
					<View
						style={{
							flex: 1,
							height: StyleSheet.hairlineWidth,
							backgroundColor: colors.outlineVariant,
						}}
					/>
					<View style={{ flexDirection: 'row', alignItems: 'center' }}>
						<Text
							variant='labelMedium'
							style={{ color: colors.onSurfaceVariant }}
						>
							{gap === 0
								? '调整切点'
								: gap > 0
									? '已跳过 ' + describeDuration(gap)
									: '调整重叠'}
						</Text>
						<Icon
							source='chevron-right'
							size={16}
							color={colors.onSurfaceVariant}
						/>
					</View>
					<View
						style={{
							flex: 1,
							height: StyleSheet.hairlineWidth,
							backgroundColor: colors.outlineVariant,
						}}
					/>
				</Pressable>
			)}
			<Swipeable
				key={item.startMs + '-' + item.endMs}
				containerStyle={{
					overflow: 'hidden',
					borderRadius: 14,
				}}
				enabled={canRemove}
				overshootRight={false}
				onSwipeableOpen={() => setSwiped(true)}
				onSwipeableWillClose={() => setSwiped(false)}
				renderRightActions={(progress, _, swipe) =>
					canRemove && (
						<Animated.View style={{ opacity: progress }}>
							<Pressable
								accessibilityRole='button'
								importantForAccessibility={
									swiped ? 'yes' : 'no-hide-descendants'
								}
								accessibilityElementsHidden={!swiped}
								disabled={!swiped}
								accessible={swiped}
								accessibilityLabel={
									swiped ? '移除第 ' + (i + 1) + ' 首' : undefined
								}
								style={{
									flex: 1,
									backgroundColor: colors.error,
									justifyContent: 'center',
									paddingHorizontal: 22,
									borderRadius: 14,
								}}
								onPress={() => {
									setSwiped(false)
									swipe.reset()
									actions.current.remove(i)
								}}
							>
								<Text style={{ color: colors.onError }}>移除</Text>
							</Pressable>
						</Animated.View>
					)
				}
			>
				<Animated.View style={[styles.row, styles.item, highlight]}>
					<UniversalCheckbox
						status={item.excluded ? 'unchecked' : 'checked'}
						onPress={() => actions.current.toggle(i)}
					/>
					<Pressable
						accessibilityRole='button'
						accessibilityLabel={'定位第 ' + (i + 1) + ' 首 ' + item.title}
						style={{ flex: 1, paddingVertical: 10, gap: 3 }}
						onPress={() => {
							actions.current.locate(i)
						}}
					>
						<Text
							variant='titleSmall'
							numberOfLines={1}
						>
							{i + 1}. {item.title}
						</Text>
						<Text
							variant='bodySmall'
							style={{
								color: colors.onSurfaceVariant,
								fontVariant: ['tabular-nums'],
							}}
						>
							{formatTimestamp(item.startMs, 'second')} –{' '}
							{formatTimestamp(item.endMs, 'second')}
							{overlaps && (
								<Text style={{ color: colors.primary }}> · 重叠</Text>
							)}
						</Text>
					</Pressable>
					<IconButton
						loading={loading}
						icon={playing ? 'stop' : 'play'}
						accessibilityLabel={
							(playing ? '停止试听' : '试听') + '第 ' + (i + 1) + ' 首'
						}
						onPress={() => actions.current.listen(i)}
					/>
					<IconButton
						icon='pencil-outline'
						accessibilityLabel={'编辑第 ' + (i + 1) + ' 首'}
						onPress={() => {
							actions.current.edit(i)
						}}
					/>
				</Animated.View>
			</Swipeable>
		</>
	)
})

interface EditorProps {
	track: Track
	durationMs: number
}

export default function SegmentEditor(props: EditorProps) {
	const [version, setVersion] = useState(0)
	const reset = useCallback(() => setVersion((value) => value + 1), [])

	return (
		<Portal.Host>
			<EditorSession
				key={version}
				{...props}
				reset={reset}
			/>
		</Portal.Host>
	)
}

function EditorSession({
	track,
	durationMs,
	reset,
}: EditorProps & { reset: () => void }) {
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const { colors } = useTheme()
	const original = track.playbackRange
	const draftKey = 'segment-draft:v1:' + track.uniqueKey
	const [draft] = useState(() => readDraft(draftKey, durationMs))
	const [mode, setMode] = useState(draft?.mode ?? 'ab')
	const splitting = mode === 'segments'
	const [loop, setLoop] = useState(draft?.ab?.loop ?? false)

	const [baseline] = useState(() => ({
		startMs: original?.startMs ?? 0,
		endMs: original?.endMs ?? durationMs,
	}))

	const [ab, setAB] = useState<SegmentRange>(draft?.ab ?? baseline)

	const list = useRef<FlatList<Piece>>(null)
	const cuts = useCuts(track, durationMs, draft?.cuts)
	const { pieces, cursor } = cuts
	const selectedIndex = useSharedValue(draft?.cuts?.index ?? 0)
	useLayoutEffect(() => {
		selectedIndex.set(cursor.getState().index)

		return cursor.subscribe(({ index }, previous) => {
			if (index !== previous.index) selectedIndex.set(index)
		})
	}, [cursor, selectedIndex])

	const overlaps = useMemo(
		() => findOverlaps(pieces, durationMs),
		[pieces, durationMs],
	)

	const included = pieces.filter((item) => !item.excluded)
	const [focus, setFocus] = useState<SegmentRange>()
	const [position, setPosition] = useState(draft?.ab?.position ?? ab.startMs)
	const [abPoint, setAbPoint] = useState(position)

	const saved = useSegmentDraft({
		key: draftKey,
		initial: draft,
		mode,
		ab,
		original: baseline,
		loop,
		position: abPoint,
		pieces,
		cursor,
		reset,
	})

	const [editing, setEditing] = useState(false)
	const [editTime, setEditTime] = useState<{ index: number; point: number }>()
	const [editPiece, setEditPiece] = useState(false)
	const previewMs = useSharedValue(-1)

	const preview = useSegmentPreview(track, (ms) => {
		if (splitting) previewMs.set(ms)
		else setPosition(ms)
	})

	const [saving, setSaving] = useState(false)
	const busy = useRef(false)
	usePreventRemove(saving, () => toast.show('正在保存，请稍候'))
	const { startMs, endMs } = ab
	const inside = position > startMs && position < endMs

	const [auto, setAuto] = useState(true)
	const [removal, setRemoval] = useState<Removal>()
	const timelineCursor = removal?.cursor ?? cursor
	// Short previews update only the transport buttons and native playhead.
	const { status } = preview

	const rangeLoading = useStore(
		status,
		(state) => state.kind === 'range' && state.loading,
	)

	const activeMode = useStore(status, (state) =>
		state.active && state.kind !== 'sample' ? state.kind : undefined,
	)

	useLayoutEffect(
		() =>
			status.subscribe((state) => {
				if (!state.active) previewMs.set(-1)
			}),
		[status, previewMs],
	)
	const [playingRow, setPlayingRow] = useState<number>()
	const [joint, setJoint] = useState<number>()

	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const revision = useRef(0)

	const cancelPending = useCallback(() => {
		clearTimeout(timer.current)
		revision.current++
	}, [])

	useFocusEffect(useCallback(() => cancelPending, [cancelPending]))
	const following = activeMode === 'continuous'

	function stop() {
		cancelPending()

		setPlayingRow(undefined)
		previewMs.set(-1)

		if (!splitting && status.getState().active) setAbPoint(position)
		preview.pause()
	}

	function sample(point: number, until = Math.min(durationMs, point + 3000)) {
		cancelPending()

		if (until <= point) return
		timer.current = setTimeout(
			() => preview.play({ startMs: point, endMs: until }, 'sample'),
			160,
		)
	}

	function toggleAuto() {
		cancelPending()
		setAuto(!auto)
	}

	function move(index: number, point: number) {
		stop()
		timelineCursor.setState({ index, point })

		if (auto) sample(point)
	}

	function locate(ms: number) {
		const { index } = timelineCursor.getState()

		if (removal) {
			move(index, Math.max(removal.startMs, Math.min(removal.endMs, ms)))

			return
		}

		const point = Math.max(0, Math.min(ms, durationMs))

		const contains = (piece: Piece) =>
			point >= piece.startMs &&
			(point < piece.endMs ||
				(point === durationMs && piece.endMs === durationMs))

		const next = contains(pieces[index]) ? index : pieces.findIndex(contains)

		if (next < 0) {
			toast.show('请在曲目范围内定位')

			return
		}

		move(next, point)
	}

	async function splitHere() {
		cancelPending()

		let at = cursor.getState()

		if (following) {
			const request = revision.current
			const point = await preview.position()

			if (request !== revision.current) return

			if (point === undefined) return

			const containsCut = (piece: Piece) =>
				point > piece.startMs && point < piece.endMs

			const index = containsCut(pieces[at.index])
				? at.index
				: pieces.findIndex(containsCut)

			if (index < 0) {
				toast.show('当前位置不在可切分的片段内')

				return
			}

			at = { index, point }
		} else stop()

		if (!cuts.split(at)) toast.show('请把剪刀移到片段内部')
	}

	async function togglePlayback() {
		if (!status.getState().active) {
			cancelPending()
			const from = timelineCursor.getState().point

			if (from >= durationMs) {
				toast.show('已到原曲末尾')

				return
			}

			preview.play(
				{ startMs: from, endMs: durationMs },
				removal ? 'range' : 'continuous',
			)

			return
		}

		if (following && !status.getState().loading) {
			const request = revision.current
			const point = await preview.position()

			if (request !== revision.current) return

			if (point !== undefined) {
				const index = pieces.findIndex(
					(p) => p.startMs <= point && p.endMs > point,
				)

				if (index >= 0) cuts.select(index, point)
			}
		}

		stop()
	}

	function play(range: SegmentRange) {
		cancelPending()

		if (status.getState().active && status.getState().kind === 'range') stop()
		else preview.play(range)
	}

	function seek(ms: number) {
		stop()
		setPosition(ms)
		setAbPoint(ms)
	}

	function adjust(start: number, end: number) {
		const range = { startMs: start, endMs: end }

		if (!adjustRange([ab], 0, range, durationMs)) return false
		stop()
		setAbPoint(position)
		setAB(range)

		return true
	}

	function select(i: number) {
		stop()
		cuts.select(i)
		setFocus({ startMs: pieces[i].startMs, endMs: pieces[i].endMs })
	}

	// Keep row handlers current without invalidating every row when the cursor moves.
	function undo() {
		setJoint(undefined)
		cancelPending()

		if (!following) stop()
		cuts.restore(false)
	}

	const rowActions: RowActions = {
		undo,
		toggle(i) {
			if (!following) stop()
			cuts.toggle(i)
		},
		listen(i) {
			if (activeMode === 'piece' && playingRow === i) {
				stop()

				return
			}

			cancelPending()

			setPlayingRow(i)
			preview.play(pieces[i], 'piece')
		},
		join(i) {
			stop()
			setJoint(i)
		},
		remove(i) {
			stop()
			beforeDelete.current = pieces
			cuts.remove(false, i)
		},
		locate(i) {
			select(i)
			list.current?.scrollToOffset({ offset: 0, animated: true })
		},
		edit(i) {
			select(i)
			setEditPiece(true)
		},
	}

	const actions = useRef(rowActions)
	const beforeDelete = useRef<Piece[] | undefined>(undefined)

	function beginRemoval() {
		stop()
		const { index, point } = cursor.getState()
		const piece = pieces[index]

		if (point < piece.startMs || point >= piece.endMs) {
			toast.show('请在要去掉的片段开头定位')

			return
		}

		setRemoval({
			startMs: piece.startMs,
			anchor: point,
			endMs: piece.endMs,
			cursor: createStore(() => ({ index, point })),
		})
	}

	function finishRemoval() {
		if (!removal) return
		stop()
		const { index, point } = removal.cursor.getState()

		if (point === removal.anchor) return

		if (
			!cuts.split(
				{ index, point: Math.min(point, removal.anchor) },
				Math.max(point, removal.anchor),
			)
		) {
			toast.show('请至少保留一段音频')

			return
		}

		beforeDelete.current = pieces
		setRemoval(undefined)
	}

	// Only the immediately preceding deletion can be undone by this toast.
	useFocusEffect(
		useCallback(() => {
			if (!beforeDelete.current || pieces === beforeDelete.current) return
			beforeDelete.current = undefined

			if (!splitting || saving || editPiece || removal || joint !== undefined)
				return
			let valid = true

			const id = toast.show('已移除片段', {
				action: {
					label: '撤销',
					onClick: () => {
						if (valid && !busy.current) actions.current.undo()
					},
				},
			})

			return () => {
				valid = false
				toast.dismiss(id)
			}
		}, [pieces, splitting, saving, editPiece, removal, joint]),
	)

	const renderPiece = useCallback(
		({ item, index: i }: { item: Piece; index: number }) => (
			<PieceRow
				item={item}
				i={i}
				selectedIndex={selectedIndex}
				overlaps={overlaps.indices.has(i)}
				gap={i > 0 ? item.startMs - pieces[i - 1].endMs : undefined}
				canRemove={pieces.length > 1}
				playing={activeMode === 'piece' && playingRow === i}
				status={status}
				actions={actions}
			/>
		),
		[selectedIndex, overlaps, pieces, activeMode, playingRow, status],
	)

	useLayoutEffect(() => {
		actions.current = rowActions
	})

	async function save(playlistId?: number, resetRange = false) {
		if (busy.current) return

		if (playlistId !== undefined) {
			const invalid = pieces.findIndex(
				(item) => !item.excluded && !item.title.trim(),
			)

			if (invalid >= 0) {
				select(invalid)
				setEditPiece(true)
				toast.error('请填写第 ' + (invalid + 1) + ' 首曲目的标题')

				return
			}
		}

		busy.current = true
		setSaving(true)

		try {
			cancelPending()
			await preview.release()

			if (playlistId !== undefined) {
				await createSegments(track, included, playlistId)
				toast.success('已创建 ' + included.length + ' 首曲目')
			} else {
				await saveRange(track, resetRange ? null : ab, !resetRange && loop)
				toast.success(resetRange ? '已恢复原曲' : '已保存播放区间')
			}
		} catch (error) {
			toast.error(error instanceof Error ? error.message : '保存失败，请重试')
			busy.current = false
			setSaving(false)

			return
		}

		saved(playlistId !== undefined)
		setSaving(false)
		requestAnimationFrame(() => router.back())
	}

	const controls = (
		<View style={styles.stack}>
			<View style={styles.row}>
				<CoverWithPlaceHolder
					id={track.uniqueKey}
					title={track.title}
					cover={track.coverUrl}
					size={48}
				/>
				<View style={{ flex: 1 }}>
					<Text
						variant='titleMedium'
						numberOfLines={1}
					>
						{track.title}
					</Text>
					<Text
						variant='bodySmall'
						numberOfLines={1}
					>
						原曲 {formatTimestamp(durationMs, 'second')} {track.artist?.name}
					</Text>
				</View>
			</View>
			<SegmentedButtons
				value={mode}
				onValueChange={(value) => {
					stop()
					setJoint(undefined)
					setRemoval(undefined)
					setMode(value)
				}}
				buttons={[
					{ value: 'ab', label: '截取片段' },
					{ value: 'segments', label: '拆成多首' },
				]}
			/>
			<View
				style={[
					styles.panel,
					{
						backgroundColor: splitting
							? colors.elevation.level1
							: colors.surfaceVariant,
					},
				]}
			>
				{!splitting && (
					<Text
						variant='labelLarge'
						style={{ textAlign: 'center', fontVariant: ['tabular-nums'] }}
					>
						播放头 {formatTimestamp(position)}
					</Text>
				)}
				<SegmentTimeline
					key={track.playbackRange?.sourceKey ?? track.uniqueKey}
					durationMs={durationMs}
					positionMs={position}
					startMs={startMs}
					endMs={endMs}
					minStartMs={0}
					maxEndMs={durationMs}
					onSeek={seek}
					onChange={adjust}
					cuts={
						splitting
							? {
									pieces,
									positionStore: timelineCursor,
									overlaps: overlaps.spans,
									gaps: overlaps.gaps,
									selectedIndex,
									focus,
									previewMs,

									onStart: stop,
									auto,
									onToggleAuto: toggleAuto,
									following,
									limits: removal && {
										startMs: removal.startMs,
										endMs: removal.endMs,
									},
									removeFrom: removal?.anchor,
									onEditTime: () => {
										stop()
										setEditTime(timelineCursor.getState())
									},
									onPoint: move,
									onJoin: (i, ms) => {
										cuts.moveJoin(i, ms)

										if (auto) sample(ms)
									},
								}
							: undefined
					}
				/>
				{splitting ? (
					<>
						<View style={styles.transport}>
							{[-100, 0, 100].map((delta) =>
								delta === 0 ? (
									<PlaybackButton
										key={delta}
										status={status}
										onPress={() => void togglePlayback()}
									/>
								) : (
									<Button
										key={delta}
										mode='contained-tonal'
										buttonColor={colors.surfaceVariant}
										textColor={colors.onSurfaceVariant}
										labelStyle={{ marginHorizontal: 2, fontSize: 13 }}
										compact
										style={{ minWidth: 0, flex: 1 }}
										onPress={() =>
											locate(
												(following
													? previewMs.get()
													: timelineCursor.getState().point) + delta,
											)
										}
									>
										{(delta > 0 ? '+' : '−') + Math.abs(delta) / 1000 + 's'}
									</Button>
								),
							)}
						</View>
						{removal ? (
							<RemovalActions
								removal={removal}
								switchEdge={() => {
									stop()
									const { index, point } = removal.cursor.getState()
									setRemoval({
										...removal,
										anchor: point,
										cursor: createStore(() => ({
											index,
											point: removal.anchor,
										})),
									})
								}}
								cancel={() => {
									stop()
									setRemoval(undefined)
								}}
								confirm={finishRemoval}
							/>
						) : (
							<View style={styles.row}>
								<Button
									style={{ flex: 1 }}
									mode='contained'
									contentStyle={{ height: 46 }}
									icon='content-cut'
									onPress={() => void splitHere()}
								>
									{following ? '按播放位置切分' : '在此切分'}
								</Button>
								{!following && (
									<Button
										mode='contained-tonal'
										contentStyle={{ height: 46 }}
										onPress={beginRemoval}
									>
										去掉一段
									</Button>
								)}
							</View>
						)}
					</>
				) : (
					<>
						<Button onPress={() => setEditing(true)}>
							A {formatTimestamp(startMs)} — B {formatTimestamp(endMs)}　调整
						</Button>
						<View style={[styles.row, { justifyContent: 'center' }]}>
							<Button
								compact
								disabled={position >= endMs || position === startMs}
								onPress={() => adjust(position, endMs)}
							>
								设为起点
							</Button>
							<Button
								mode='contained'
								loading={rangeLoading}
								onPress={() => {
									const from = inside ? position : startMs

									if (activeMode !== 'range') setPosition(from)
									play({ startMs: from, endMs })
								}}
							>
								{activeMode === 'range'
									? '停止试听'
									: inside
										? '从此试听'
										: '试听'}
							</Button>
							<Button
								compact
								disabled={position <= startMs || position === endMs}
								onPress={() => adjust(startMs, position)}
							>
								设为终点
							</Button>
						</View>
					</>
				)}
			</View>
			{!splitting && (
				<View style={[styles.stack, { paddingBottom: insets.bottom + 16 }]}>
					<View style={[styles.row, { justifyContent: 'space-between' }]}>
						<Text variant='bodyLarge'>保存后单曲循环</Text>
						<UniversalSwitch
							value={loop}
							onValueChange={setLoop}
						/>
					</View>
					<Button
						mode='contained'
						loading={saving}
						disabled={saving}
						onPress={() => void save()}
					>
						{loop ? '保存并循环播放' : '保存播放片段'}
					</Button>
					{original && (
						<Button
							disabled={saving}
							onPress={() => void save(undefined, true)}
						>
							重置为完整原曲
						</Button>
					)}
				</View>
			)}
			{splitting && !removal && (
				<View style={[styles.row, { flexWrap: 'wrap' }]}>
					<Text
						variant='titleMedium'
						style={{ flex: 1 }}
					>
						曲目 · {pieces.length} 首
					</Text>
					<SegmentImport
						track={track}
						durationMs={durationMs}
						onOpen={stop}
						onImport={(chapters) => {
							stop()
							setFocus({ startMs: 0, endMs: durationMs })
							setJoint(undefined)
							cuts.replace(chapters)
						}}
					/>
				</View>
			)}
			{splitting &&
				!removal &&
				pieces.length === 1 &&
				pieces[0].startMs === 0 &&
				pieces[0].endMs === durationMs &&
				pieces[0].automaticTitle && (
					<Text
						variant='bodySmall'
						style={{ color: colors.onSurfaceVariant, marginBottom: 8 }}
					>
						拖到歌曲分界处切分，遇到串场或聊天可选「去掉一段」。
					</Text>
				)}
		</View>
	)

	return (
		<>
			<EditorHeader>
				{splitting && !removal && (
					<>
						<Appbar.Action
							icon='undo'
							accessibilityLabel='撤销'
							disabled={saving || !cuts.canUndo}
							onPress={undo}
						/>
						<Appbar.Action
							icon='redo'
							accessibilityLabel='重做'
							disabled={saving || !cuts.canRedo}
							onPress={() => {
								setJoint(undefined)
								cancelPending()

								if (!following) stop()
								cuts.restore(true)
							}}
						/>
					</>
				)}
			</EditorHeader>
			<View
				style={styles.screen}
				pointerEvents={saving ? 'none' : 'auto'}
			>
				<FlatList
					ref={list}
					data={splitting && !removal ? pieces : []}

					initialNumToRender={6}
					windowSize={5}
					removeClippedSubviews={false}
					ListHeaderComponent={controls}
					contentContainerStyle={styles.content}
					renderItem={renderPiece}
				/>
				{splitting && !removal && (
					<View
						style={[
							styles.footer,
							{
								paddingBottom: insets.bottom + 12,
								backgroundColor: colors.surface,
								borderTopColor: colors.outlineVariant,
							},
						]}
					>
						<Button
							mode='contained'
							icon='playlist-plus'
							contentStyle={{ height: 48 }}
							disabled={saving || !included.length}
							loading={saving}
							onPress={() => {
								stop()
								openModal('BatchAddTracksToLocalPlaylist', {
									localOnly: track.source === 'local',
									onSelect: (id) => void save(id),
								})
							}}
						>
							保存 {included.length} 首到歌单
						</Button>
					</View>
				)}
				{editing && (
					<RangeDialog
						range={ab}
						dismiss={() => setEditing(false)}
						apply={adjust}
					/>
				)}
				{editTime !== undefined && (
					<TimeDialog
						range={removal ?? { startMs: 0, endMs: durationMs }}
						initial={editTime.point}
						dismiss={() => setEditTime(undefined)}
						locate={locate}
					/>
				)}
				{joint !== undefined && (
					<BoundaryEditor
						previous={pieces[joint - 1]}
						next={pieces[joint]}
						duration={durationMs}
						previewMs={previewMs}
						auto={auto}
						toggleAuto={toggleAuto}
						stop={stop}
						sample={sample}
						preview={play}
						status={status}
						close={() => {
							stop()
							setJoint(undefined)
						}}
						apply={(end, start) => cuts.moveJoin(joint, end, start)}
					/>
				)}
				{editPiece && (
					<PieceEditor
						originalCover={track.coverUrl}
						onDelete={() => rowActions.remove(cursor.getState().index)}
						duration={durationMs}
						cuts={cuts}
						active={activeMode === 'range'}
						loading={rangeLoading}
						preview={play}
						close={() => {
							stop()
							setEditPiece(false)
						}}
					/>
				)}
			</View>
		</>
	)
}

export function EditorHeader({ children }: { children?: React.ReactNode }) {
	const router = useRouter()

	return (
		<Appbar.Header>
			<Appbar.BackAction onPress={() => router.back()} />
			<Appbar.Content title='编辑播放片段' />
			{children}
		</Appbar.Header>
	)
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
		width: '100%',
		maxWidth: MAX_WIDTH.search,
		alignSelf: 'center',
	},
	content: { padding: 16 },
	stack: { gap: 10 },
	panel: {
		paddingHorizontal: 12,
		paddingBottom: 14,
		paddingTop: 4,
		borderRadius: 18,
		gap: 4,
	},
	transport: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		gap: 4,
	},
	row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
	item: {
		paddingHorizontal: 4,
		minHeight: 64,
	},
	footer: {
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 16,
		paddingTop: 12,
	},
})
