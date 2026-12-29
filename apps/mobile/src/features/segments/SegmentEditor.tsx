import { useRouter } from 'expo-router'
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
import {
	Button,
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

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import UniversalCheckbox from '@/components/common/UniversalCheckbox'
import UniversalSwitch from '@/components/common/UniversalSwitch'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { openModal } from '@/hooks/stores/useModalStore'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import type { Track } from '@/types/core/media'
import toast from '@/utils/toast'

import PieceEditor from './PieceEditor'
import SegmentImport from './SegmentImport'
import SegmentWaveform from './SegmentWaveform'
import { createSegments, saveRange } from './storage'
import {
	adjustRange,
	findOverlaps,
	formatTimestamp,
	parseTimestamp,
	type SegmentRange,
} from './timeline'
import { useCuts, type Piece } from './useCuts'
import { useSegmentPreview } from './useSegmentPreview'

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
	const [text, setText] = useState(formatTimestamp(initial))
	const point = parseTimestamp(text)
	const valid = point > range.startMs && point < range.endMs

	return (
		<Portal>
			<Dialog
				visible
				onDismiss={dismiss}
			>
				<Dialog.Title>移动剪刀</Dialog.Title>
				<Dialog.Content style={styles.stack}>
					<TextInput
						mode='outlined'
						label='切分时间（分:秒）'
						value={text}
						onChangeText={setText}
						autoFocus
						selectTextOnFocus
					/>
					{valid ? (
						<View style={{ gap: 4 }}>
							<Text>
								前一首　{formatTimestamp(range.startMs)} —{' '}
								{formatTimestamp(point)}
							</Text>
							<Text>
								后一首　{formatTimestamp(point)} —{' '}
								{formatTimestamp(range.endMs)}
							</Text>
						</View>
					) : (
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
						onPress={() => {
							dismiss()
							locate(point)
						}}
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
	const [start, setStart] = useState(formatTimestamp(range.startMs))
	const [end, setEnd] = useState(formatTimestamp(range.endMs))
	const [error, setError] = useState(false)

	return (
		<Portal>
			<Dialog
				visible
				onDismiss={dismiss}
			>
				<Dialog.Title>调整时间</Dialog.Title>
				<Dialog.Content style={styles.stack}>
					<TextInput
						label='A · 起点'
						value={start}
						onChangeText={setStart}
						autoFocus
					/>
					<TextInput
						label='B · 终点'
						value={end}
						onChangeText={setEnd}
					/>
					<Text>
						{error
							? '请检查时间格式、先后顺序和相邻片段范围'
							: '格式 01:23.456 或 1:02:03'}
					</Text>
				</Dialog.Content>
				<Dialog.Actions>
					<Button onPress={dismiss}>取消</Button>
					<Button
						onPress={() => {
							if (apply(parseTimestamp(start), parseTimestamp(end))) dismiss()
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

interface RowActions {
	toggle: (index: number) => void
	locate: (index: number) => void
	edit: (index: number) => void
}

const PieceRow = memo(function PieceRow({
	item,
	i,
	selectedIndex,
	overlaps,
	actions,
}: {
	item: Piece
	i: number
	selectedIndex: SharedValue<number>
	overlaps: boolean
	actions: RefObject<RowActions>
}) {
	const { colors } = useTheme()

	const highlight = useAnimatedStyle(() => ({
		backgroundColor:
			selectedIndex.get() === i ? colors.primaryContainer : colors.surface,
	}))

	return (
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
					{formatTimestamp(item.startMs)} – {formatTimestamp(item.endMs)}
					{overlaps && <Text style={{ color: colors.primary }}> · 重叠</Text>}
				</Text>
			</Pressable>
			<IconButton
				icon='dots-horizontal'
				accessibilityLabel={'编辑第 ' + (i + 1) + ' 首'}
				onPress={() => {
					actions.current.edit(i)
				}}
			/>
		</Animated.View>
	)
})

export default function SegmentEditor({
	track,
	durationMs,
}: {
	track: Track
	durationMs: number
}) {
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const { colors } = useTheme()
	const original = track.playbackRange
	const [mode, setMode] = useState('ab')
	const splitting = mode === 'segments'
	const [loop, setLoop] = useState(false)

	const [ab, setAB] = useState<SegmentRange>({
		startMs: original?.startMs ?? 0,
		endMs: original?.endMs ?? durationMs,
	})

	const list = useRef<FlatList<Piece>>(null)
	const cuts = useCuts(track, durationMs)
	const { pieces, cursor } = cuts
	const selectedIndex = useSharedValue(0)
	useLayoutEffect(() => {
		selectedIndex.set(cursor.getState().index)

		return cursor.subscribe(({ index }, previous) => {
			if (index !== previous.index) selectedIndex.set(index)
		})
	}, [cursor, selectedIndex])
	const overlaps = useMemo(() => findOverlaps(pieces), [pieces])
	const included = pieces.filter((item) => !item.excluded)
	const [focus, setFocus] = useState<SegmentRange>()
	const [position, setPosition] = useState(ab.startMs)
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

	function stop() {
		previewMs.set(-1)
		void preview.stop()
	}

	function play(range: SegmentRange) {
		if (preview.active) stop()
		else preview.play(range)
	}

	function seek(ms: number) {
		stop()
		setPosition(ms)
	}

	function adjust(start: number, end: number) {
		const range = { startMs: start, endMs: end }

		if (!adjustRange([ab], 0, range, durationMs)) return false
		stop()
		setAB(range)

		return true
	}

	function select(i: number) {
		stop()
		cuts.select(i)
		setFocus({ startMs: pieces[i].startMs, endMs: pieces[i].endMs })
	}

	// Keep row handlers current without invalidating every row when the cursor moves.
	const rowActions: RowActions = {
		toggle: cuts.toggle,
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

	const renderPiece = useCallback(
		({ item, index: i }: { item: Piece; index: number }) => (
			<PieceRow
				item={item}
				i={i}
				selectedIndex={selectedIndex}
				overlaps={overlaps.indices.has(i)}
				actions={actions}
			/>
		),
		[selectedIndex, overlaps],
	)

	useLayoutEffect(() => {
		actions.current = rowActions
	})

	async function save(playlistId?: number, reset = false) {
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
			await preview.stop()

			if (playlistId !== undefined) {
				await createSegments(track, included, playlistId)
				toast.success('已创建 ' + included.length + ' 首曲目')
			} else {
				await saveRange(track, reset ? null : ab, !reset && loop)
				toast.success(reset ? '已恢复原曲' : '已保存播放区间')
			}
		} catch (error) {
			toast.error(error instanceof Error ? error.message : '保存失败，请重试')
			busy.current = false
			setSaving(false)

			return
		}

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
						原曲 {formatTimestamp(durationMs)} {track.artist?.name}
					</Text>
				</View>
			</View>
			<SegmentedButtons
				value={mode}
				onValueChange={(value) => {
					stop()
					setMode(value)
				}}
				buttons={[
					{ value: 'ab', label: original?.segmentId ? '片段 AB' : '原曲 AB' },
					{ value: 'segments', label: '独立曲目' },
				]}
			/>
			{splitting && (
				<SegmentImport
					track={track}
					durationMs={durationMs}
					onOpen={stop}
					onImport={(chapters) => {
						stop()
						setFocus({ startMs: 0, endMs: durationMs })
						cuts.replace(chapters)
					}}
				/>
			)}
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
				<SegmentWaveform
					track={track}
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
									positionStore: cursor,
									overlaps: overlaps.spans,
									selectedIndex,
									focus,
									previewMs,
									previewActive: preview.active,
									onStart: stop,
									onEditTime: () => {
										stop()
										setEditTime(cursor.getState())
									},
									onPoint: cuts.select,
									onJoin: cuts.moveJoin,
								}
							: undefined
					}
				/>
				{splitting ? (
					<View style={[styles.row, { marginTop: 10 }]}>
						<Button
							style={{ flex: 1 }}
							mode='outlined'
							icon={preview.active ? 'stop' : 'play'}
							onPress={() => {
								const { index, point } = cursor.getState()
								const piece = pieces[index]
								play({
									startMs: Math.max(piece.startMs, point - 2500),
									endMs: Math.min(piece.endMs, point + 2500),
								})
							}}
						>
							{preview.active ? '停止试听' : '试听'}
						</Button>
						<Button
							style={{ flex: 1 }}
							mode='contained'
							icon='content-cut'
							onPress={() => {
								stop()

								if (!cuts.split()) toast.show('片段太短，请先调整范围')
							}}
						>
							切分
						</Button>
					</View>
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
								设为 A
							</Button>
							<Button
								mode='contained'
								onPress={() => {
									const from = inside ? position : startMs

									if (!preview.active) setPosition(from)
									play({ startMs: from, endMs })
								}}
							>
								{preview.active ? '停止试听' : inside ? '从此试听' : '试听'}
							</Button>
							<Button
								compact
								disabled={position <= startMs || position === endMs}
								onPress={() => adjust(startMs, position)}
							>
								设为 B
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
						{loop ? '保存并循环播放' : '保存 AB 区间'}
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
			{splitting && (
				<View style={styles.row}>
					<Text
						variant='titleMedium'
						style={{ flex: 1 }}
					>
						曲目列表 · {pieces.length} 首
					</Text>
					<IconButton
						icon='undo'
						accessibilityLabel='撤销'
						disabled={!cuts.canUndo}
						onPress={() => {
							stop()
							cuts.restore(false)
						}}
					/>
					<IconButton
						icon='redo'
						accessibilityLabel='重做'
						disabled={!cuts.canRedo}
						onPress={() => {
							stop()
							cuts.restore(true)
						}}
					/>
				</View>
			)}
		</View>
	)

	return (
		<View
			style={styles.screen}
			pointerEvents={saving ? 'none' : 'auto'}
		>
			<FlatList
				ref={list}
				data={splitting ? pieces : []}

				initialNumToRender={6}
				windowSize={5}
				removeClippedSubviews={false}
				ListHeaderComponent={controls}
				contentContainerStyle={styles.content}
				renderItem={renderPiece}
			/>
			{splitting && (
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
					range={pieces[editTime.index]}
					initial={editTime.point}
					dismiss={() => setEditTime(undefined)}
					locate={(ms) => cuts.select(editTime.index, ms)}
				/>
			)}
			{editPiece && (
				<PieceEditor
					duration={durationMs}
					cuts={cuts}
					active={preview.active}
					preview={play}
					close={() => {
						stop()
						setEditPiece(false)
					}}
				/>
			)}
		</View>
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
	row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
	item: {
		borderRadius: 14,
		paddingHorizontal: 4,
		minHeight: 64,
		marginBottom: 4,
	},
	footer: {
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 16,
		paddingTop: 12,
	},
})
