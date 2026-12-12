import {
	Orpheus,
	type AnalysisStats,
	type FullTrackFeatures,
	type SoundProfile,
	type Track,
	type TransitionHistoryRecord,
	type TransitionOutcome,
} from '@bbplayer/orpheus'
import * as Clipboard from 'expo-clipboard'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { FlatList, Platform, Pressable, StyleSheet, View } from 'react-native'
import { useMMKVBoolean } from 'react-native-mmkv'
import {
	Appbar,
	Chip,
	Divider,
	Switch,
	Text,
	useTheme,
	type MD3Theme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
	beatSkipLabel,
	echoSkipLabel,
	skipReasonLabel,
	TRANSITION_MODE_LABELS,
} from '@/features/player/utils/transition'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import { AUTOMIX_FEEDBACK_ENABLED_KEY } from '@/lib/player/transitionFeedback'
import { mmkv } from '@/utils/mmkv-instance'
import toast from '@/utils/toast'

const OUTCOME_LABELS: Record<TransitionOutcome, string> = {
	done: '完成',
	skipped: '没做',
	aborted: '没接上',
	cancelled: '接上前取消',
	interrupted: '接上后打断',
}

type Filter = 'all' | TransitionOutcome

const PROFILE_LIMIT = 8

const OUTCOME_LABEL_MAP = new Map<string, string>(
	Object.entries(OUTCOME_LABELS),
)

const MODE_LABEL_MAP = new Map<string, string>(
	Object.entries(TRANSITION_MODE_LABELS),
)

const outcomeLabel = (k: string) => OUTCOME_LABEL_MAP.get(k) ?? k
const modeLabel = (k: string) => MODE_LABEL_MAP.get(k) ?? k

/** 计数表：按次数从多到少 */
function countBy<T>(items: T[], key: (item: T) => string | null | undefined) {
	const map = new Map<string, number>()

	for (const item of items) {
		const k = key(item)

		if (k == null) continue
		map.set(k, (map.get(k) ?? 0) + 1)
	}

	return [...map.entries()].sort((a, b) => b[1] - a[1])
}

function stat(values: (number | null | undefined)[]) {
	const xs = values.filter((v): v is number => v != null && Number.isFinite(v))

	if (xs.length === 0) return null
	const sorted = [...xs].sort((a, b) => a - b)
	const sum = xs.reduce((a, b) => a + b, 0)

	return {
		n: xs.length,
		avg: sum / xs.length,
		median: sorted[Math.floor(sorted.length / 2)],
		max: sorted[sorted.length - 1],
		min: sorted[0],
	}
}

function fmt(value: number | null | undefined, digits = 1, unit = '') {
	if (value == null || !Number.isFinite(value)) return '—'

	return `${value.toFixed(digits)}${unit}`
}

function pct(n: number, total: number) {
	return total === 0 ? '—' : `${((n / total) * 100).toFixed(0)}%`
}

const pad = (n: number) => String(n).padStart(2, '0')

function formatTime(at: number) {
	const d = new Date(at)

	return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function reasonLabel(record: TransitionHistoryRecord) {
	const r = record.reason

	if (!r) return null

	if (record.outcome === 'skipped') return skipReasonLabel(r)

	return r
}

function trackName(track: TransitionHistoryRecord['from']) {
	if (!track) return '—'

	return track.title ?? track.id
}

function Section({
	title,
	children,
	theme,
}: {
	title: string
	children: React.ReactNode
	theme: MD3Theme
}) {
	return (
		<View style={styles.section}>
			<Text
				variant='titleSmall'
				style={{ color: theme.colors.primary, marginBottom: 6 }}
			>
				{title}
			</Text>
			{children}
		</View>
	)
}

function Row({
	label,
	value,
	theme,
}: {
	label: string
	value: string
	theme: MD3Theme
}) {
	return (
		<View style={styles.row}>
			<Text
				variant='bodyMedium'
				style={[styles.rowLabel, { color: theme.colors.onSurfaceVariant }]}
			>
				{label}
			</Text>
			<Text
				variant='bodyMedium'
				style={styles.rowValue}
			>
				{value}
			</Text>
		</View>
	)
}

function CountTable({
	rows,
	total,
	label,
	theme,
}: {
	rows: [string, number][]
	total: number
	label?: (key: string) => string
	theme: MD3Theme
}) {
	if (rows.length === 0) {
		return (
			<Text
				variant='bodySmall'
				style={{ color: theme.colors.onSurfaceVariant }}
			>
				无
			</Text>
		)
	}

	return rows.map(([key, n]) => (
		<Row
			key={key}
			label={label ? `${label(key)}（${key}）` : key}
			value={`${n} 次 · ${pct(n, total)}`}
			theme={theme}
		/>
	))
}

const formatBytes = (n: number) =>
	n >= 1024 * 1024
		? `${(n / 1024 / 1024).toFixed(1)} MB`
		: `${(n / 1024).toFixed(1)} KB`

const SEGMENT_LABELS = new Map<string, string>([
	['TAIL', '结尾'],
	['HEAD', '开头'],
	['FULL', '全曲'],
	['PARTIAL', '全曲（听过的部分）'],
])

/** Discogs 风格 `Genre---Style` 只显示后半 */
function styleName(label: string): string {
	const i = label.indexOf('---')

	return i >= 0 ? label.slice(i + 3) : label
}

const ATTACK_LABELS = new Map([
	['SHARP', '猛起'],
	['NORMAL', '正常起'],
	['SLOW', '渐起'],
])

function fullSummary(f: FullTrackFeatures | null): string {
	if (!f) return '还没晋升（全曲听够九成后才有）'
	const parts: string[] = []

	if (f.bpm != null)
		parts.push(
			`${f.bpm.toFixed(1)} BPM（${Math.round((f.beatConfidence ?? 0) * 100)}%，${f.barBeats ?? '?'} 拍）`,
		)

	if (f.camelot)
		parts.push(
			`调 ${f.camelot}（${Math.round((f.keyConfidence ?? 0) * 100)}%）`,
		)

	if (f.integratedLufs != null)
		parts.push(`${f.integratedLufs.toFixed(1)} LUFS`)

	if (f.vocalRatio != null)
		parts.push(`人声 ${Math.round(f.vocalRatio * 100)}%`)

	if (f.headAttack) parts.push(ATTACK_LABELS.get(f.headAttack) ?? f.headAttack)

	if (f.tailFadeMs != null)
		parts.push(`尾渐弱 ${(f.tailFadeMs / 1000).toFixed(1)}s`)

	return parts.join(' · ')
}

function SoundProfileSection({
	track,
	profile,
	titles,
	theme,
}: {
	track: Track | null
	profile: SoundProfile | null
	titles: Map<string, string>
	theme: MD3Theme
}) {
	if (!track || !profile) return null

	return (
		<Section
			title={`音色 · ${track.title ?? track.id}`}
			theme={theme}
		>
			{profile.styles.length === 0 ? (
				<Row
					label='风格'
					value='还没听够（全曲分析写入后才有）'
					theme={theme}
				/>
			) : (
				<Row
					label='风格'
					value={profile.styles
						.map((s) => `${styleName(s.label)} ${Math.round(s.score * 100)}%`)
						.join(' · ')}
					theme={theme}
				/>
			)}
			<Row
				label='整首'
				value={fullSummary(profile.full)}
				theme={theme}
			/>
			{profile.similar.map((s) => (
				<Row
					key={s.mediaId}
					label={`相似 ${s.score.toFixed(3)}`}
					value={titles.get(s.mediaId) ?? s.mediaId}
					theme={theme}
				/>
			))}
		</Section>
	)
}

function AnalysisCache({
	stats,
	theme,
	onClear,
}: {
	stats: AnalysisStats | null
	theme: MD3Theme
	onClear: () => void
}) {
	if (!stats) return null

	return (
		<Section
			title='分析缓存'
			theme={theme}
		>
			<Row
				label='歌数'
				value={String(stats.tracks)}
				theme={theme}
			/>
			{Object.entries(stats.segments).map(([kind, seg]) => (
				<Row
					key={kind}
					label={SEGMENT_LABELS.get(kind) ?? kind}
					value={`${seg.count} 条（当前版本 ${seg.current}）· ${formatBytes(seg.bytes)}`}
					theme={theme}
				/>
			))}
			<Row
				label='音色向量'
				value={`${stats.embeddings} 条 · ${formatBytes(stats.embeddingBytes)} / 上限 ${formatBytes(stats.embeddingCapBytes)} · 风格标签 ${stats.tagScores} 条`}
				theme={theme}
			/>
			<Row
				label='明细'
				value={`${formatBytes(stats.detailBytes)} / 上限 ${formatBytes(stats.detailCapBytes)}`}
				theme={theme}
			/>
			<Row
				label='文件'
				value={formatBytes(stats.fileBytes)}
				theme={theme}
			/>
			<Row
				label='版本'
				value={`算法 ${stats.analyzerVersion} · 表结构 ${stats.schemaVersion}`}
				theme={theme}
			/>
			<Pressable onPress={onClear}>
				<Text
					variant='labelLarge'
					style={{ color: theme.colors.error, paddingVertical: 8 }}
				>
					清空分析缓存
				</Text>
			</Pressable>
		</Section>
	)
}

const statText = (v: ReturnType<typeof stat>, digits = 1, unit = '') =>
	v
		? `均 ${fmt(v.avg, digits, unit)} · 中 ${fmt(v.median, digits, unit)} · 最大 ${fmt(v.max, digits, unit)}（${v.n}）`
		: '—'

function Stats({
	records,
	theme,
}: {
	records: TransitionHistoryRecord[]
	theme: MD3Theme
}) {
	const s = useMemo(() => {
		const done = records.filter((r) => r.outcome === 'done')
		const beatMix = done.filter((r) => r.plan?.mode === 'beat_mix')

		return {
			total: records.length,
			done,
			beatMix,
			outcomes: countBy(records, (r) => r.outcome),
			modes: countBy(done, (r) => r.plan?.mode),
			sources: countBy(done, (r) => r.plan?.source),
			beatSkips: countBy(done, (r) => r.plan?.beatSkip ?? 'beat_mix'),
			skipReasons: countBy(
				records.filter((r) => r.outcome !== 'done'),
				(r) => `${r.outcome}:${r.reason ?? '?'}`,
			),
			echoSkips: countBy(done, (r) => r.plan?.echoSkip),
			halved: countBy(beatMix, (r) => r.plan?.halved),
			mixBeats: countBy(beatMix, (r) =>
				r.plan?.mixBeats == null ? null : `${r.plan.mixBeats} 拍`,
			),
			analysis: countBy(
				records.filter((r) => r.outcome !== 'skipped' || r.from),
				(r) => `结尾 ${r.tailStatus ?? '?'} / 开头 ${r.headStatus ?? '?'}`,
			),
			wash: done.filter((r) => r.plan?.wash).length,
			stretched: beatMix.filter(
				(r) => r.plan?.auxSpeed != null && r.plan.auxSpeed !== 1,
			).length,
			align: stat(done.map((r) => r.mixer?.alignError)),
			late: stat(done.map((r) => r.mixer?.lateMs)),
			peak: stat(done.map((r) => r.mixer?.peakDb)),
			limited: stat(done.map((r) => r.mixer?.limitedMs)),
			gaps: done.filter((r) => (r.mixer?.inGaps ?? 0) > 0).length,
			jumps: done.filter(
				(r) => (r.mixer?.inJumps ?? 0) + (r.mixer?.outJumps ?? 0) > 0,
			).length,
			clipped: done.filter((r) => (r.mixer?.clippedSamples ?? 0) > 0).length,
			tempoDiff: stat(beatMix.map((r) => r.plan?.tempoDiffPct)),
			vocalClash: stat(beatMix.map((r) => r.plan?.vocalClash)),
			tailConf: stat(done.map((r) => r.tailBeats?.confidence)),
			headConf: stat(done.map((r) => r.headBeats?.confidence)),
		}
	}, [records])

	const doneN = s.done.length

	return (
		<>
			<Section
				title={`总览（共 ${s.total} 条）`}
				theme={theme}
			>
				<CountTable
					rows={s.outcomes}
					total={s.total}
					label={(k) => outcomeLabel(k)}
					theme={theme}
				/>
			</Section>
			<Section
				title={`过渡方式（完成的 ${doneN} 次）`}
				theme={theme}
			>
				<CountTable
					rows={s.modes}
					total={doneN}
					label={(k) => modeLabel(k)}
					theme={theme}
				/>
				<Row
					label='冲刷'
					value={`${s.wash} 次 · ${pct(s.wash, doneN)}`}
					theme={theme}
				/>
				<CountTable
					rows={s.sources}
					total={doneN}
					label={(k) => (k === 'analyzed' ? '按分析结果' : '默认时长')}
					theme={theme}
				/>
			</Section>
			<Section
				title='对拍'
				theme={theme}
			>
				<CountTable
					rows={s.beatSkips}
					total={doneN}
					label={(k) => (k === 'beat_mix' ? '做成了' : (beatSkipLabel(k) ?? k))}
					theme={theme}
				/>
				<Divider style={styles.divider} />
				<CountTable
					rows={s.mixBeats}
					total={s.beatMix.length}
					theme={theme}
				/>
				<CountTable
					rows={s.halved}
					total={s.beatMix.length}
					label={(k) => `按一半速度：${k}`}
					theme={theme}
				/>
				<Row
					label='上一首变速'
					value={`${s.stretched} 次 · ${pct(s.stretched, s.beatMix.length)}`}
					theme={theme}
				/>
				<Row
					label='速度差'
					value={statText(s.tempoDiff, 2, '%')}
					theme={theme}
				/>
				<Row
					label='人声重叠'
					value={statText(s.vocalClash, 2)}
					theme={theme}
				/>
				<Row
					label='结尾节拍置信度'
					value={statText(s.tailConf, 2)}
					theme={theme}
				/>
				<Row
					label='开头节拍置信度'
					value={statText(s.headConf, 2)}
					theme={theme}
				/>
			</Section>
			<Section
				title='回声收尾没做的原因'
				theme={theme}
			>
				<CountTable
					rows={s.echoSkips}
					total={doneN}
					label={(k) => echoSkipLabel(k) ?? k}
					theme={theme}
				/>
			</Section>
			<Section
				title='没做 / 失败的原因'
				theme={theme}
			>
				<CountTable
					rows={s.skipReasons}
					total={s.total - doneN}
					label={(k) => {
						const [outcome, reason] = k.split(':')

						return `${outcomeLabel(outcome)} · ${
							outcome === 'skipped' ? skipReasonLabel(reason) : reason
						}`
					}}
					theme={theme}
				/>
			</Section>
			<Section
				title='分析状态'
				theme={theme}
			>
				<CountTable
					rows={s.analysis}
					total={s.total}
					theme={theme}
				/>
			</Section>
			<Section
				title='混音质量（完成的）'
				theme={theme}
			>
				<Row
					label='对齐误差'
					value={statText(s.align, 3)}
					theme={theme}
				/>
				<Row
					label='下一首晚到'
					value={statText(s.late, 0, 'ms')}
					theme={theme}
				/>
				<Row
					label='峰值'
					value={statText(s.peak, 1, 'dB')}
					theme={theme}
				/>
				<Row
					label='限幅时长'
					value={statText(s.limited, 0, 'ms')}
					theme={theme}
				/>
				<Row
					label='有断流'
					value={`${s.gaps} 次 · ${pct(s.gaps, doneN)}`}
					theme={theme}
				/>
				<Row
					label='有时间跳变'
					value={`${s.jumps} 次 · ${pct(s.jumps, doneN)}`}
					theme={theme}
				/>
				<Row
					label='有硬削波'
					value={`${s.clipped} 次 · ${pct(s.clipped, doneN)}`}
					theme={theme}
				/>
			</Section>
		</>
	)
}

const formatBeats = (b: TransitionHistoryRecord['tailBeats']) =>
	b
		? `${fmt(b.bpm, 1)} BPM · 置信 ${fmt(b.confidence, 2)}${b.barBeats ? ` · ${b.barBeats}/小节` : ''}${b.halved ? ' · 减半' : ''}`
		: '—'

const formatKey = (k: TransitionHistoryRecord['tailKey']) =>
	k ? `${k.name} (${k.camelot}) · ${fmt(k.confidence, 2)}` : '—'

function RecordDetail({
	record,
	theme,
}: {
	record: TransitionHistoryRecord
	theme: MD3Theme
}) {
	const p = record.plan
	const m = record.mixer

	const rows: [string, string][] = [
		[
			'上一首',
			`${trackName(record.from)}${record.from?.artist ? ` - ${record.from.artist}` : ''}`,
		],
		[
			'下一首',
			`${trackName(record.to)}${record.to?.artist ? ` - ${record.to.artist}` : ''}`,
		],
		[
			'分析',
			`结尾 ${record.tailStatus ?? '—'} / 开头 ${record.headStatus ?? '—'}`,
		],
		['结尾节拍', formatBeats(record.tailBeats)],
		['开头节拍', formatBeats(record.headBeats)],
		['调性', `${formatKey(record.tailKey)} → ${formatKey(record.headKey)}`],
	]

	if (p) {
		rows.push(
			['方式', `${TRANSITION_MODE_LABELS[p.mode] ?? p.mode} · ${p.source}`],
			[
				'没对拍',
				p.beatSkip ? `${beatSkipLabel(p.beatSkip)}（${p.beatSkip}）` : '—',
			],
			[
				'切点',
				`${fmt(p.cutMs / 1000, 2, 's')}，下一首从 ${fmt(p.inStartMs / 1000, 2, 's')}`,
			],
			[
				'保持 / 淡出',
				`${fmt(p.outHoldMs, 0, 'ms')} / ${fmt(p.outFadeMs, 0, 'ms')}`,
			],
			[
				'进入 / 淡入',
				`${fmt(p.inOffsetMs, 0, 'ms')} / ${fmt(p.inFadeMs, 0, 'ms')}`,
			],
		)

		if (p.mode === 'beat_mix') {
			rows.push(
				[
					'对拍',
					`${p.mixBeats ?? '—'} 拍 · 换低音 ${fmt(p.bassSwapMs, 0, 'ms')}`,
				],
				[
					'速度',
					`差 ${fmt(p.tempoDiffPct, 2, '%')} · 变速 ${fmt(p.auxSpeed, 4)}`,
				],
				[
					'网格',
					`${p.tailGrid ?? '—'} → ${p.headGrid ?? '—'}${p.halved ? ` · 减半 ${p.halved}` : ''}`,
				],
				['代价 / 人声', `${fmt(p.cost, 2)} / ${fmt(p.vocalClash, 2)}`],
			)
		}

		if (p.echoDelayMs != null || p.echoSkip) {
			rows.push([
				'回声',
				p.echoDelayMs != null
					? `间隔 ${fmt(p.echoDelayMs, 0, 'ms')} · 提前 ${fmt(p.echoBackMs, 0, 'ms')} · 人声 ${fmt(p.echoVocal, 2)}`
					: `没做：${echoSkipLabel(p.echoSkip)}`,
			])
		}

		if (p.wash)
			rows.push(['冲刷', `前 ${p.washBeforeMs}ms / 后 ${p.washAfterMs}ms`])
	}

	if (m) {
		rows.push(
			[
				'对齐',
				`误差 ${fmt(m.alignError, 3)} · 偏移 ${fmt(m.alignOffsetMs, 1, 'ms')} · 晚到 ${fmt(m.lateMs, 0, 'ms')}`,
			],
			[
				'电平',
				`峰值 ${fmt(m.peakDb, 1, 'dB')} · 限幅 ${fmt(m.limitedMs, 0, 'ms')} · 削波 ${m.clippedSamples ?? 0}`,
			],
			[
				'断流 / 跳变',
				`${m.inGaps ?? 0} 次 ${fmt(m.inGapMs, 0, 'ms')} / 进 ${m.inJumps ?? 0} 出 ${m.outJumps ?? 0} 最大 ${fmt(m.maxJumpMs, 1, 'ms')}`,
			],
			[
				'结束原因',
				`${m.reason ?? '—'} · ${m.sampleRate ?? '—'}Hz${m.outRate != null ? ` · 实际变速 ${fmt(m.outRate, 4)}` : ''}`,
			],
		)
	}

	if (record.userChoice) rows.push(['用户选择', record.userChoice])

	if (record.automix) {
		const a = record.automix

		rows.push(
			[
				'AutoMix',
				`旧 ${modeLabel(a.legacyMode.toLowerCase())} ${fmt(a.legacyCutMs / 1000, 2, 's')}（${fmt(a.legacyScore, 2)}）→ 模型 ${modeLabel(a.modelMode.toLowerCase())} ${fmt(a.modelCutMs / 1000, 2, 's')}（${fmt(a.modelScore, 2)}）`,
			],
			[
				'AutoMix 输入',
				`候选 ${a.candidates} · 整曲向量 A${a.tailProfile ? '✓' : '✗'} B${a.headProfile ? '✓' : '✗'}`,
			],
		)
	}

	return (
		<View style={styles.detail}>
			{rows.map(([label, value]) => (
				<Row
					key={label}
					label={label}
					value={value}
					theme={theme}
				/>
			))}
		</View>
	)
}

function RecordItem({
	record,
	theme,
}: {
	record: TransitionHistoryRecord
	theme: MD3Theme
}) {
	const [open, setOpen] = useState(false)
	const p = record.plan

	const outcomeColor =
		record.outcome === 'done'
			? theme.colors.primary
			: record.outcome === 'skipped'
				? theme.colors.onSurfaceVariant
				: theme.colors.error

	const summary =
		record.outcome === 'done' && p
			? `${TRANSITION_MODE_LABELS[p.mode] ?? p.mode}${p.mode === 'beat_mix' && p.mixBeats ? ` ${p.mixBeats}拍` : ''}${p.wash ? ' · 冲刷' : ''}${p.beatSkip ? ` · ${beatSkipLabel(p.beatSkip)}` : ''}`
			: `${OUTCOME_LABELS[record.outcome]}${record.reason ? ` · ${reasonLabel(record)}` : ''}`

	return (
		<Pressable
			onPress={() => setOpen((v) => !v)}
			onLongPress={() => {
				void Clipboard.setStringAsync(JSON.stringify(record, null, 2))
				toast.success('已复制这条记录')
			}}
			style={styles.item}
		>
			<View style={styles.itemHeader}>
				<Text
					variant='labelMedium'
					style={{ color: outcomeColor }}
				>
					{summary}
				</Text>
				<Text
					variant='labelSmall'
					style={{ color: theme.colors.onSurfaceVariant }}
				>
					{formatTime(record.at)}
				</Text>
			</View>
			<Text
				variant='bodyMedium'
				numberOfLines={open ? undefined : 1}
			>
				{trackName(record.from)} → {trackName(record.to)}
			</Text>
			{open ? (
				<RecordDetail
					record={record}
					theme={theme}
				/>
			) : null}
		</Pressable>
	)
}

export default function TransitionDebugScreen() {
	const theme = useTheme()
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const [records, setRecords] = useState<TransitionHistoryRecord[]>([])
	const [filter, setFilter] = useState<Filter>('all')
	const [showStats, setShowStats] = useState(true)
	const [cache, setCache] = useState<AnalysisStats | null>(null)
	const [track, setTrack] = useState<Track | null>(null)
	const [profile, setProfile] = useState<SoundProfile | null>(null)

	const [autoMixShadow, setAutoMixShadow] = useState(
		() => Platform.OS === 'android' && Orpheus.autoMixShadowEnabled,
	)

	const [autoMixModel, setAutoMixModel] = useState(
		() => Platform.OS === 'android' && Orpheus.autoMixModelEnabled,
	)

	const [autoMixIgnoreGuards, setAutoMixIgnoreGuards] = useState(
		() => Platform.OS === 'android' && Orpheus.autoMixIgnoreGuards,
	)

	const [autoMixIntroSkip, setAutoMixIntroSkip] = useState(
		() => Platform.OS === 'android' && Orpheus.autoMixIntroSkipEnabled,
	)

	const [feedbackEnabled, setFeedbackEnabled] = useMMKVBoolean(
		AUTOMIX_FEEDBACK_ENABLED_KEY,
		mmkv,
	)

	const load = useCallback(async () => {
		if (Platform.OS !== 'android') return

		try {
			setCache(await Orpheus.getAnalysisStats())
		} catch (error) {
			toast.error('读取分析缓存失败', { description: String(error) })
		}

		try {
			const current = await Orpheus.getCurrentTrack()
			setTrack(current)
			setProfile(
				current
					? await Orpheus.getSoundProfile(current.id, PROFILE_LIMIT)
					: null,
			)
		} catch (error) {
			toast.error('读取音色失败', { description: String(error) })
		}

		try {
			const json = await Orpheus.getTransitionHistory()
			// SAFETY: native TransitionHistory.json() 只写出 CrossfadeController.record 产生的记录数组，结构与 TransitionHistoryRecord 一致
			const parsed = JSON.parse(json) as TransitionHistoryRecord[]
			setRecords(parsed.toReversed())
		} catch (error) {
			toast.error('读取过渡历史失败', { description: String(error) })
		}
	}, [])

	useFocusEffect(
		useCallback(() => {
			void load()
		}, [load]),
	)

	const clear = async () => {
		await Orpheus.clearTransitionHistory()
		setRecords([])
		toast.success('已清空')
	}

	const clearCache = async () => {
		await Orpheus.clearAnalysisCache()
		setCache(await Orpheus.getAnalysisStats())
		toast.success('已清空分析缓存')
	}

	const copyAll = () => {
		void Clipboard.setStringAsync(JSON.stringify(records.toReversed()))
		toast.success(`已复制 ${records.length} 条记录`)
	}

	const filtered = useMemo(
		() =>
			filter === 'all' ? records : records.filter((r) => r.outcome === filter),
		[records, filter],
	)

	// 相似歌只有 id：用过渡历史里见过的歌名
	const titles = useMemo(() => {
		const map = new Map<string, string>()

		for (const r of records) {
			for (const t of [r.from, r.to]) {
				if (t?.title)
					map.set(t.id, t.artist ? `${t.title} - ${t.artist}` : t.title)
			}
		}

		return map
	}, [records])

	const filters: Filter[] = [
		'all',
		'done',
		'skipped',
		'aborted',
		'cancelled',
		'interrupted',
	]

	return (
		<View
			style={[styles.container, { backgroundColor: theme.colors.background }]}
		>
			<Appbar.Header elevated={false}>
				<Appbar.BackAction onPress={() => router.back()} />
				<Appbar.Content title='过渡调试' />
				<Appbar.Action
					icon='refresh'
					onPress={() => void load()}
				/>
				<Appbar.Action
					icon='content-copy'
					onPress={copyAll}
				/>
				<Appbar.Action
					icon='delete-outline'
					onPress={() => void clear()}
				/>
			</Appbar.Header>
			<FlatList
				data={filtered}
				keyExtractor={(item, index) => `${item.at}-${index}`}
				contentContainerStyle={[
					styles.content,
					{ paddingBottom: insets.bottom + 40 },
				]}
				ListHeaderComponent={
					<>
						<Pressable onPress={() => setShowStats((v) => !v)}>
							<Text
								variant='labelLarge'
								style={{ color: theme.colors.primary, paddingVertical: 8 }}
							>
								{showStats ? '收起统计' : '展开统计'}
							</Text>
						</Pressable>
						{showStats ? (
							<>
								<SoundProfileSection
									track={track}
									profile={profile}
									titles={titles}
									theme={theme}
								/>
								<AnalysisCache
									stats={cache}
									theme={theme}
									onClear={() => void clearCache()}
								/>
								<Section
									title='AutoMix 模型'
									theme={theme}
								>
									<View style={styles.row}>
										<Text style={styles.rowLabel}>Shadow（只记录）</Text>
										<Switch
											value={autoMixShadow}
											onValueChange={(value) => {
												Orpheus.autoMixShadowEnabled = value
												setAutoMixShadow(value)
											}}
										/>
									</View>
									<View style={styles.row}>
										<Text style={styles.rowLabel}>模型接管</Text>
										<Switch
											value={autoMixModel}
											onValueChange={(value) => {
												Orpheus.autoMixModelEnabled = value
												setAutoMixModel(value)
											}}
										/>
									</View>
									<View style={styles.row}>
										<Text style={styles.rowLabel}>关闭全部硬护栏（实验）</Text>
										<Switch
											value={autoMixIgnoreGuards}
											onValueChange={(value) => {
												Orpheus.autoMixIgnoreGuards = value
												setAutoMixIgnoreGuards(value)
											}}
										/>
									</View>
									<View style={styles.row}>
										<Text style={styles.rowLabel}>跳过无拍前奏（实验）</Text>
										<Switch
											value={autoMixIntroSkip}
											onValueChange={(value) => {
												Orpheus.autoMixIntroSkipEnabled = value
												setAutoMixIntroSkip(value)
											}}
										/>
									</View>
									<View style={styles.row}>
										<Text style={styles.rowLabel}>过渡后评价</Text>
										<Switch
											value={feedbackEnabled ?? false}
											onValueChange={setFeedbackEnabled}
										/>
									</View>
									<Text
										variant='bodySmall'
										style={{ opacity: 0.7, paddingTop: 4 }}
									>
										Shadow 只写入过渡历史和 logcat；模型接管会直接改播放方案。
										关闭硬护栏会放开节拍置信度、速度差、拍号、变速上限等限制；
										跳过无拍前奏会让下一首从拍子可信处开始。两项都只用于实验。
										过渡后评价会在每次过渡完成后弹出一张卡片，选择只写入
										automix-feedback.jsonl，不影响播放。
									</Text>
								</Section>
								<Stats
									records={records}
									theme={theme}
								/>
							</>
						) : null}
						<View style={styles.filters}>
							{filters.map((f) => (
								<Chip
									key={f}
									compact
									selected={filter === f}
									onPress={() => setFilter(f)}
								>
									{f === 'all'
										? `全部 ${records.length}`
										: `${OUTCOME_LABELS[f]} ${records.filter((r) => r.outcome === f).length}`}
								</Chip>
							))}
						</View>
						<Text
							variant='bodySmall'
							style={{ color: theme.colors.onSurfaceVariant, marginBottom: 4 }}
						>
							点按展开详情，长按复制这条记录的 JSON
						</Text>
					</>
				}
				ItemSeparatorComponent={Divider}
				ListEmptyComponent={
					<Text
						variant='bodyMedium'
						style={{
							color: theme.colors.onSurfaceVariant,
							paddingVertical: 24,
						}}
					>
						{Platform.OS === 'android' ? '还没有过渡记录' : '仅 Android 支持'}
					</Text>
				}
				renderItem={({ item }) => (
					<RecordItem
						record={item}
						theme={theme}
					/>
				)}
			/>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	content: {
		paddingHorizontal: 16,
		width: '100%',
		maxWidth: MAX_WIDTH.content,
		alignSelf: 'center',
	},
	section: {
		paddingVertical: 10,
	},
	row: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		gap: 12,
		paddingVertical: 3,
	},
	rowLabel: {
		flexShrink: 1,
	},
	rowValue: {
		flexShrink: 1,
		textAlign: 'right',
		fontVariant: ['tabular-nums'],
	},
	divider: {
		marginVertical: 6,
	},
	filters: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 6,
		paddingVertical: 10,
	},
	item: {
		paddingVertical: 10,
		gap: 2,
	},
	itemHeader: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		alignItems: 'center',
	},
	detail: {
		marginTop: 6,
	},
})
