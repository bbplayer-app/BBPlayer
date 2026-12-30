import {
	Orpheus,
	type AnalysisStats,
	type FullTrackFeatures,
	type SoundProfile,
	type Track,
	type TransitionHistoryCounts,
	type TransitionHistoryRecord,
	type TransitionOutcome,
} from '@bbplayer/orpheus'
import { type } from 'arktype'
import * as Clipboard from 'expo-clipboard'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import {
	ActivityIndicator,
	FlatList,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	View,
} from 'react-native'
import { useMMKVBoolean } from 'react-native-mmkv'
import {
	Appbar,
	Chip,
	Divider,
	Icon,
	SegmentedButtons,
	Surface,
	Switch,
	Text,
	useTheme,
	type MD3Theme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
	beatSkipLabel,
	echoSkipLabel,
	effectLabels,
	programStats,
	transitionLabel,
	skipReasonLabel,
	TRANSITION_MODE_LABELS,
} from '@/features/player/utils/transition'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import { AUTOMIX_FEEDBACK_ENABLED_KEY } from '@/lib/player/transitionFeedback'
import { mmkv } from '@/utils/mmkv-instance'
import toast from '@/utils/toast'

const PAGE_SIZE = 50
const STATS_WINDOW = 1000
const PROFILE_LIMIT = 8

const OUTCOME_LABELS: Record<TransitionOutcome, string> = {
	done: '完成',
	skipped: '没做',
	aborted: '没接上',
	cancelled: '接上前取消',
	interrupted: '接上后打断',
}

const FILTERS: TransitionOutcome[] = [
	'done',
	'skipped',
	'aborted',
	'cancelled',
	'interrupted',
]

const BIAS_MODES = [
	{ key: 'BEAT_MIX', label: '对拍' },
	{ key: 'ECHO_OUT', label: '回声' },
	{ key: 'HARD_CUT', label: '硬切' },
	{ key: 'CROSSFADE', label: '交叉淡化' },
	{ key: 'FADE_THEN_CUT', label: '淡出再切' },
]

const BIAS_LABELS = ['很少', '较少', '标准', '较多', '很多']

type Filter = 'all' | TransitionOutcome

type Tab = 'records' | 'stats' | 'analysis' | 'settings'

const OUTCOME_LABEL_MAP = new Map<string, string>(
	Object.entries(OUTCOME_LABELS),
)

const MODE_LABEL_MAP = new Map<string, string>(
	Object.entries(TRANSITION_MODE_LABELS),
)

const outcomeLabel = (k: string) => OUTCOME_LABEL_MAP.get(k) ?? k

function generationLabel(generation: number) {
	return 'Gen ' + (generation >= 60 ? (generation / 10).toFixed(1) : generation)
}

const modeLabel = (k: string) => MODE_LABEL_MAP.get(k) ?? k

function parseRecords(json: string): TransitionHistoryRecord[] {
	// SAFETY: native TransitionHistory.json() 只返回 CrossfadeController.record 写入的记录
	return JSON.parse(json) as TransitionHistoryRecord[]
}

const BiasSchema = type({ '[string]': 'number' })

function parseBias(json: string) {
	try {
		const parsed = BiasSchema(JSON.parse(json))

		if (parsed instanceof type.errors) return {}

		return Object.fromEntries(
			Object.entries(parsed).map(([key, level]) => [
				key,
				Math.max(-2, Math.min(2, Math.round(level))),
			]),
		)
	} catch {
		return {}
	}
}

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

function outcomeColor(outcome: string, theme: MD3Theme) {
	if (outcome === 'done') return theme.colors.primary

	if (outcome === 'skipped') return theme.colors.onSurfaceVariant

	return theme.colors.error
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

function Card({
	title,
	subtitle,
	icon,
	right,
	children,
	theme,
}: {
	title: string
	subtitle?: string
	icon: string
	right?: React.ReactNode
	children: React.ReactNode
	theme: MD3Theme
}) {
	return (
		<Surface
			elevation={0}
			style={[
				styles.card,
				{
					backgroundColor: theme.colors.elevation.level1,
					borderColor: theme.colors.outlineVariant,
				},
			]}
		>
			<View style={styles.cardHeader}>
				<View style={styles.cardHeaderText}>
					<View style={styles.cardTitleRow}>
						<Icon
							source={icon}
							size={18}
							color={theme.colors.primary}
						/>
						<Text variant='titleSmall'>{title}</Text>
					</View>
					{subtitle ? (
						<Text
							variant='bodySmall'
							style={{ color: theme.colors.onSurfaceVariant }}
						>
							{subtitle}
						</Text>
					) : null}
				</View>
				{right}
			</View>
			{children}
		</Surface>
	)
}

function Kpi({
	label,
	value,
	hint,
	theme,
}: {
	label: string
	value: string
	hint?: string
	theme: MD3Theme
}) {
	return (
		<View
			style={[styles.kpi, { backgroundColor: theme.colors.surfaceVariant }]}
		>
			<Text
				variant='headlineSmall'
				style={styles.num}
			>
				{value}
			</Text>
			<Text
				variant='labelMedium'
				style={{ color: theme.colors.onSurfaceVariant }}
			>
				{label}
			</Text>
			{hint ? (
				<Text
					variant='labelSmall'
					style={{ color: theme.colors.onSurfaceVariant }}
				>
					{hint}
				</Text>
			) : null}
		</View>
	)
}

function Metric({
	label,
	value,
	detail,
	theme,
}: {
	label: string
	value: string
	detail?: string
	theme: MD3Theme
}) {
	return (
		<View
			style={[styles.metric, { backgroundColor: theme.colors.surfaceVariant }]}
		>
			<Text
				variant='labelSmall'
				style={{ color: theme.colors.onSurfaceVariant }}
			>
				{label}
			</Text>
			<Text
				variant='titleMedium'
				style={styles.num}
			>
				{value}
			</Text>
			{detail ? (
				<Text
					variant='labelSmall'
					style={{ color: theme.colors.onSurfaceVariant }}
				>
					{detail}
				</Text>
			) : null}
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

function CountRow({
	label,
	count,
	total,
	color,
	theme,
}: {
	label: string
	count: number
	total: number
	color?: string
	theme: MD3Theme
}) {
	const ratio = total > 0 ? count / total : 0

	return (
		<View style={styles.countRow}>
			<View style={styles.countTop}>
				<Text
					variant='bodyMedium'
					numberOfLines={1}
					style={styles.countLabel}
				>
					{label}
				</Text>
				<Text
					variant='labelMedium'
					style={[styles.num, { color: theme.colors.onSurfaceVariant }]}
				>
					{count} · {pct(count, total)}
				</Text>
			</View>
			<View
				style={[
					styles.barTrack,
					{ backgroundColor: theme.colors.surfaceVariant },
				]}
			>
				<View
					style={[
						styles.barFill,
						{
							width: `${Math.round(ratio * 100)}%`,
							backgroundColor: color ?? theme.colors.primary,
						},
					]}
				/>
			</View>
		</View>
	)
}

function SwitchRow({
	label,
	description,
	value,
	onChange,
	theme,
}: {
	label: string
	description?: string
	value: boolean
	onChange: (value: boolean) => void
	theme: MD3Theme
}) {
	return (
		<View style={styles.switchRow}>
			<View style={styles.switchText}>
				<Text variant='bodyLarge'>{label}</Text>
				{description ? (
					<Text
						variant='bodySmall'
						style={{ color: theme.colors.onSurfaceVariant }}
					>
						{description}
					</Text>
				) : null}
			</View>
			<Switch
				value={value}
				onValueChange={onChange}
			/>
		</View>
	)
}

function BiasRow({
	label,
	level,
	onChange,
	theme,
}: {
	label: string
	level: number
	onChange: (level: number) => void
	theme: MD3Theme
}) {
	return (
		<View style={styles.biasRow}>
			<Text variant='bodyMedium'>{label}</Text>
			<View style={styles.biasLevels}>
				{BIAS_LABELS.map((text, index) => {
					const value = index - 2
					const selected = level === value

					return (
						<Pressable
							key={value}
							onPress={() => onChange(value)}
							style={[
								styles.biasPill,
								{
									backgroundColor: selected
										? theme.colors.secondaryContainer
										: theme.colors.surfaceVariant,
								},
							]}
						>
							<Text
								variant='labelSmall'
								style={{
									color: selected
										? theme.colors.onSecondaryContainer
										: theme.colors.onSurfaceVariant,
								}}
							>
								{text}
							</Text>
						</Pressable>
					)
				})}
			</View>
		</View>
	)
}

function SoundProfileCard({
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
		<Card
			title={`音色 · ${track.title ?? track.id}`}
			subtitle='当前播放的歌'
			icon='music-note'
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
		</Card>
	)
}

function AnalysisCacheCard({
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
		<Card
			title='分析缓存'
			subtitle={`算法 ${stats.analyzerVersion} · 表结构 ${stats.schemaVersion}`}
			icon='database'
			theme={theme}
			right={
				<Pressable onPress={onClear}>
					<Text
						variant='labelMedium'
						style={{ color: theme.colors.error }}
					>
						清空
					</Text>
				</Pressable>
			}
		>
			<View style={styles.metricGrid}>
				<Metric
					label='歌数'
					value={String(stats.tracks)}
					theme={theme}
				/>
				<Metric
					label='文件'
					value={formatBytes(stats.fileBytes)}
					theme={theme}
				/>
				<Metric
					label='音色向量'
					value={String(stats.embeddings)}
					detail={`${formatBytes(stats.embeddingBytes)} / ${formatBytes(stats.embeddingCapBytes)}`}
					theme={theme}
				/>
				<Metric
					label='明细'
					value={formatBytes(stats.detailBytes)}
					detail={`上限 ${formatBytes(stats.detailCapBytes)}`}
					theme={theme}
				/>
			</View>
			{Object.entries(stats.segments).map(([kind, seg]) => (
				<Row
					key={kind}
					label={SEGMENT_LABELS.get(kind) ?? kind}
					value={`${seg.count} 条（当前版本 ${seg.current}）· ${formatBytes(seg.bytes)}`}
					theme={theme}
				/>
			))}
			<Row
				label='风格标签'
				value={`${stats.tagScores} 条`}
				theme={theme}
			/>
		</Card>
	)
}

const statDetail = (v: ReturnType<typeof stat>, digits = 1, unit = '') =>
	v
		? `中 ${fmt(v.median, digits, unit)} · 最大 ${fmt(v.max, digits, unit)} · n=${v.n}`
		: '无数据'

function Stats({
	records,
	totalCount,
	theme,
}: {
	records: TransitionHistoryRecord[]
	totalCount: number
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
			modes: countBy(done, (r) => r.plan && transitionLabel(r.plan)),
			sources: countBy(done, (r) => r.plan?.source),
			beatSkips: countBy(done, (r) =>
				r.plan?.mode === 'beat_mix'
					? 'beat_mix'
					: (r.plan?.beatSkip ?? '未对拍'),
			),
			effects: countBy(
				done.flatMap((r) => (r.plan ? effectLabels(r.plan) : [])),
				(label) => label,
			),
			generations: countBy(done, (r) => {
				const model = r.automix

				if (!model?.modelGeneration) return null

				return (
					generationLabel(model.modelGeneration) +
					(model.usedModel === false ? ' · 回退' : '')
				)
			}),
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
	const windowLabel = `最近 ${s.total} 次${totalCount > s.total ? ` · 共 ${totalCount} 次` : ''}`

	return (
		<View style={styles.stack}>
			<Card
				title='结果'
				subtitle={windowLabel}
				icon='chart-donut'
				theme={theme}
			>
				{s.outcomes.map(([key, n]) => (
					<CountRow
						key={key}
						label={outcomeLabel(key)}
						count={n}
						total={s.total}
						color={outcomeColor(key, theme)}
						theme={theme}
					/>
				))}
				<Divider style={styles.divider} />
				<Text variant='labelLarge'>没做 / 失败原因</Text>
				{s.skipReasons.length === 0 ? (
					<Text
						variant='bodySmall'
						style={{ color: theme.colors.onSurfaceVariant }}
					>
						无
					</Text>
				) : (
					s.skipReasons.map(([key, n]) => {
						const [outcome, reason] = key.split(':')

						return (
							<CountRow
								key={key}
								label={`${outcomeLabel(outcome)} · ${
									outcome === 'skipped'
										? skipReasonLabel(reason)
										: (reason ?? '?')
								}`}
								count={n}
								total={s.total - doneN}
								color={outcomeColor(outcome, theme)}
								theme={theme}
							/>
						)
					})
				)}
			</Card>
			<Card
				title='过渡方式'
				subtitle={`完成的 ${doneN} 次`}
				icon='swap-horizontal'
				theme={theme}
			>
				{s.modes.map(([key, n]) => (
					<CountRow
						key={key}
						label={key}
						count={n}
						total={doneN}
						theme={theme}
					/>
				))}
				<Divider style={styles.divider} />
				{s.generations.map(([key, n]) => (
					<CountRow
						key={key}
						label={key}
						count={n}
						total={doneN}
						theme={theme}
					/>
				))}
				{s.sources.map(([key, n]) => (
					<CountRow
						key={key}
						label={key === 'analyzed' ? '按分析结果' : '默认时长'}
						count={n}
						total={doneN}
						theme={theme}
					/>
				))}
				<Row
					label='冲刷'
					value={`${s.wash} 次 · ${pct(s.wash, doneN)}`}
					theme={theme}
				/>
				{s.echoSkips.length > 0 ? (
					<>
						<Divider style={styles.divider} />
						<Text variant='labelLarge'>回声收尾没做的原因</Text>
						{s.echoSkips.map(([key, n]) => (
							<CountRow
								key={key}
								label={echoSkipLabel(key) ?? key}
								count={n}
								total={doneN}
								theme={theme}
							/>
						))}
					</>
				) : null}
			</Card>
			{s.effects.length > 0 && (
				<Card
					title='叠加效果'
					subtitle='同一次过渡可以组合多种效果'
					icon='tune'
					theme={theme}
				>
					{s.effects.map(([key, n]) => (
						<CountRow
							key={key}
							label={key}
							count={n}
							total={doneN}
							theme={theme}
						/>
					))}
				</Card>
			)}
			<Card
				title='对拍'
				subtitle={`对拍 ${s.beatMix.length} 次`}
				icon='metronome'
				theme={theme}
			>
				{s.beatSkips.map(([key, n]) => (
					<CountRow
						key={key}
						label={key === 'beat_mix' ? '做成了' : (beatSkipLabel(key) ?? key)}
						count={n}
						total={doneN}
						theme={theme}
					/>
				))}
				{s.mixBeats.map(([key, n]) => (
					<CountRow
						key={key}
						label={key}
						count={n}
						total={s.beatMix.length}
						theme={theme}
					/>
				))}
				<View style={styles.metricGrid}>
					<Metric
						label='速度差'
						value={fmt(s.tempoDiff?.avg, 2, '%')}
						detail={statDetail(s.tempoDiff, 2, '%')}
						theme={theme}
					/>
					<Metric
						label='人声重叠'
						value={fmt(s.vocalClash?.avg, 2)}
						detail={statDetail(s.vocalClash, 2)}
						theme={theme}
					/>
					<Metric
						label='结尾置信'
						value={fmt(s.tailConf?.avg, 2)}
						detail={statDetail(s.tailConf, 2)}
						theme={theme}
					/>
					<Metric
						label='开头置信'
						value={fmt(s.headConf?.avg, 2)}
						detail={statDetail(s.headConf, 2)}
						theme={theme}
					/>
				</View>
				<Row
					label='按一半速度'
					value={
						s.halved.length === 0
							? '无'
							: s.halved.map(([key, n]) => `${key} ${n}`).join(' · ')
					}
					theme={theme}
				/>
				<Row
					label='上一首变速'
					value={`${s.stretched} 次 · ${pct(s.stretched, s.beatMix.length)}`}
					theme={theme}
				/>
			</Card>
			<Card
				title='混音质量'
				subtitle={`完成的 ${doneN} 次`}
				icon='waveform'
				theme={theme}
			>
				<View style={styles.metricGrid}>
					<Metric
						label='对齐误差'
						value={fmt(s.align?.avg, 3)}
						detail={statDetail(s.align, 3)}
						theme={theme}
					/>
					<Metric
						label='下一首晚到'
						value={fmt(s.late?.avg, 0, 'ms')}
						detail={statDetail(s.late, 0, 'ms')}
						theme={theme}
					/>
					<Metric
						label='峰值'
						value={fmt(s.peak?.avg, 1, 'dB')}
						detail={statDetail(s.peak, 1, 'dB')}
						theme={theme}
					/>
					<Metric
						label='限幅时长'
						value={fmt(s.limited?.avg, 0, 'ms')}
						detail={statDetail(s.limited, 0, 'ms')}
						theme={theme}
					/>
				</View>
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
			</Card>
			<Card
				title='分析状态'
				subtitle={`全部 ${s.total} 次`}
				icon='database-check'
				theme={theme}
			>
				{s.analysis.map(([key, n]) => (
					<CountRow
						key={key}
						label={key}
						count={n}
						total={s.total}
						theme={theme}
					/>
				))}
			</Card>
		</View>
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
			['方式', `${transitionLabel(p)} · ${p.source}`],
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

		for (const { label, value } of programStats(p)) rows.push([label, value])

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

		const bias = Object.entries(a.bias ?? {})
			.map(
				([mode, offset]) =>
					`${modeLabel(mode.toLowerCase())} ${offset > 0 ? '+' : ''}${offset.toFixed(1)}`,
			)
			.join(' · ')

		rows.push(
			[
				'模型',
				`${a.modelGeneration ? `${generationLabel(a.modelGeneration)} · ` : ''}${a.usedModel && p ? transitionLabel(p) : modeLabel(a.modelMode.toLowerCase())} ${fmt(a.modelCutMs / 1000, 2, 's')} · 分 ${fmt(a.modelScore, 2)} → ${fmt(a.biasedScore, 2)}${a.usedModel === false ? ' · 未采用（回退）' : ''}`,
			],
			['偏置', bias || '无'],
			[
				'候选',
				`${a.candidates} 个 · 整曲向量 A${a.tailProfile ? '✓' : '✗'} B${a.headProfile ? '✓' : '✗'}`,
			],
		)
	}

	return (
		<View
			style={[styles.detail, { borderTopColor: theme.colors.outlineVariant }]}
		>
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

	const summary =
		record.outcome === 'done' && p
			? [
					transitionLabel(p) + (p.mixBeats ? ' ' + p.mixBeats + ' 拍' : ''),
					...effectLabels(p),
					p.wash && '冲刷',
					beatSkipLabel(p.beatSkip),
				]
					.filter(Boolean)
					.join(' · ')
			: `${OUTCOME_LABELS[record.outcome]}${record.reason ? ` · ${reasonLabel(record)}` : ''}`

	const from = `${trackName(record.from)}${record.from?.artist ? ` · ${record.from.artist}` : ''}`
	const to = `${trackName(record.to)}${record.to?.artist ? ` · ${record.to.artist}` : ''}`

	return (
		<Pressable
			onPress={() => setOpen((v) => !v)}
			onLongPress={() => {
				void Clipboard.setStringAsync(JSON.stringify(record, null, 2))
				toast.success('已复制这条记录')
			}}
			android_ripple={{ color: theme.colors.surfaceVariant }}
			style={styles.recordPressable}
		>
			<Surface
				elevation={0}
				style={[
					styles.recordCard,
					{
						backgroundColor: theme.colors.elevation.level1,
						borderColor: theme.colors.outlineVariant,
					},
				]}
			>
				<View style={styles.recordHeader}>
					<View
						style={[
							styles.dot,
							{ backgroundColor: outcomeColor(record.outcome, theme) },
						]}
					/>
					<Text
						variant='titleSmall'
						numberOfLines={2}
						style={styles.recordTitle}
					>
						{summary}
					</Text>
					<Text
						variant='labelSmall'
						style={[styles.num, { color: theme.colors.onSurfaceVariant }]}
					>
						{formatTime(record.at)}
					</Text>
					<Icon
						source={open ? 'chevron-up' : 'chevron-down'}
						size={18}
						color={theme.colors.onSurfaceVariant}
					/>
				</View>
				<Text
					variant='bodySmall'
					numberOfLines={1}
					style={{ color: theme.colors.onSurfaceVariant }}
				>
					{from} → {to}
				</Text>
				{open ? (
					<RecordDetail
						record={record}
						theme={theme}
					/>
				) : null}
			</Surface>
		</Pressable>
	)
}

async function copyRecentTransitions() {
	try {
		const json = await Orpheus.getTransitionHistory(STATS_WINDOW, 0)
		const all = parseRecords(json)

		await Clipboard.setStringAsync(JSON.stringify(all.toReversed()))
		toast.success(`已复制最近 ${all.length} 条`)
	} catch (error) {
		toast.error('复制失败', { description: String(error) })
	}
}

export default function TransitionDebugScreen() {
	const theme = useTheme()
	const router = useRouter()
	const insets = useSafeAreaInsets()
	const haveTrack = useHasCurrentTrack()
	const [tab, setTab] = useState<Tab>('records')
	const [records, setRecords] = useState<TransitionHistoryRecord[]>([])

	const [statsRecords, setStatsRecords] = useState<TransitionHistoryRecord[]>(
		[],
	)

	const [counts, setCounts] = useState<TransitionHistoryCounts | null>(null)
	const [filter, setFilter] = useState<Filter>('all')
	const [cache, setCache] = useState<AnalysisStats | null>(null)
	const [track, setTrack] = useState<Track | null>(null)
	const [profile, setProfile] = useState<SoundProfile | null>(null)
	const [loading, setLoading] = useState(true)
	const [refreshing, setRefreshing] = useState(false)
	const [loadingMore, setLoadingMore] = useState(false)
	const [hasMore, setHasMore] = useState(true)

	const [autoMixIntroSkip, setAutoMixIntroSkip] = useState(
		() => Platform.OS === 'android' && Orpheus.autoMixIntroSkipEnabled,
	)

	const [bias, setBias] = useState<Record<string, number>>(() =>
		Platform.OS === 'android' ? parseBias(Orpheus.autoMixBiasJson) : {},
	)

	const [feedbackEnabled, setFeedbackEnabled] = useMMKVBoolean(
		AUTOMIX_FEEDBACK_ENABLED_KEY,
		mmkv,
	)

	const setBiasLevel = (mode: string, level: number) => {
		const next = { ...bias }

		if (level === 0) delete next[mode]
		else next[mode] = level

		setBias(next)
		Orpheus.autoMixBiasJson = JSON.stringify(next)
	}

	const resetBias = () => {
		setBias({})
		Orpheus.autoMixBiasJson = '{}'
	}

	const load = useCallback(async (showSpinner = true) => {
		if (Platform.OS !== 'android') {
			setLoading(false)

			return
		}

		if (showSpinner) setLoading(true)

		try {
			const [pageJson, statsJson, nextCounts] = await Promise.all([
				Orpheus.getTransitionHistory(PAGE_SIZE, 0),
				Orpheus.getTransitionHistory(STATS_WINDOW, 0),
				Orpheus.getTransitionCounts(),
			])

			const first = parseRecords(pageJson)

			setRecords(first)
			setStatsRecords(parseRecords(statsJson))
			setCounts(nextCounts)
			setHasMore(first.length === PAGE_SIZE)
		} catch (error) {
			toast.error('读取过渡历史失败', { description: String(error) })
		} finally {
			setLoading(false)
			setRefreshing(false)
		}
	}, [])

	const loadCache = useCallback(async () => {
		if (Platform.OS !== 'android') return

		try {
			setCache(await Orpheus.getAnalysisStats())
		} catch (error) {
			toast.error('读取分析缓存失败', { description: String(error) })
		}
	}, [])

	const loadProfile = useCallback(async () => {
		if (Platform.OS !== 'android') return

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
	}, [])

	useFocusEffect(
		useCallback(() => {
			void load()
			void loadCache()
			void loadProfile()
		}, [load, loadCache, loadProfile]),
	)

	const refresh = () => {
		setRefreshing(true)
		void load(false)
		void loadCache()
		void loadProfile()
	}

	const loadMore = useCallback(async () => {
		if (loadingMore || !hasMore) return

		setLoadingMore(true)

		try {
			const json = await Orpheus.getTransitionHistory(PAGE_SIZE, records.length)

			const next = parseRecords(json)

			setRecords((prev) => [...prev, ...next])
			setHasMore(next.length === PAGE_SIZE)
		} catch (error) {
			toast.error('加载更多失败', { description: String(error) })
		} finally {
			setLoadingMore(false)
		}
	}, [hasMore, loadingMore, records.length])

	const clear = async () => {
		await Orpheus.clearTransitionHistory()
		setRecords([])
		setStatsRecords([])
		setCounts((previous) => ({ ...previous, total: 0, outcomes: {} }))
		setHasMore(false)
		toast.success('已清空')
	}

	const clearCache = async () => {
		await Orpheus.clearAnalysisCache()
		setCache(await Orpheus.getAnalysisStats())
		toast.success('已清空分析缓存')
	}

	const filtered = useMemo(
		() =>
			filter === 'all' ? records : records.filter((r) => r.outcome === filter),
		[filter, records],
	)

	// 相似歌只有 id：用过渡历史里见过的歌名
	const titles = useMemo(() => {
		const map = new Map<string, string>()

		for (const r of statsRecords) {
			for (const t of [r.from, r.to]) {
				if (t?.title)
					map.set(t.id, t.artist ? `${t.title} - ${t.artist}` : t.title)
			}
		}

		return map
	}, [statsRecords])

	const kpi = useMemo(() => {
		const done = statsRecords.filter((r) => r.outcome === 'done')
		const beatMix = done.filter((r) => r.plan?.mode === 'beat_mix')
		const align = stat(done.map((r) => r.mixer?.alignError))
		const gaps = done.filter((r) => (r.mixer?.inGaps ?? 0) > 0).length

		return {
			total: counts?.total ?? statsRecords.length,
			window: statsRecords.length,
			done: done.length,
			beats: beatMix.length,
			align: align?.avg ?? null,
			gaps,
		}
	}, [counts?.total, statsRecords])

	const onTabChange = (value: string) => {
		if (
			value === 'records' ||
			value === 'stats' ||
			value === 'analysis' ||
			value === 'settings'
		)
			setTab(value)
	}

	return (
		<View style={styles.container}>
			<Appbar.Header elevated={false}>
				<Appbar.BackAction onPress={() => router.back()} />
				<Appbar.Content
					title={
						counts?.modelGeneration === undefined
							? '过渡调试'
							: '过渡调试 · ' +
								(counts.modelGeneration === null
									? '规则回退'
									: generationLabel(counts.modelGeneration))
					}
				/>
				<Appbar.Action
					icon='refresh'
					onPress={refresh}
				/>
				<Appbar.Action
					icon='content-copy'
					onPress={() => void copyRecentTransitions()}
				/>
				<Appbar.Action
					icon='delete-outline'
					onPress={() => void clear()}
				/>
			</Appbar.Header>
			<SegmentedButtons
				density='small'
				value={tab}
				onValueChange={onTabChange}
				buttons={[
					{ value: 'records', label: '记录' },
					{ value: 'stats', label: '统计' },
					{ value: 'analysis', label: '分析' },
					{ value: 'settings', label: '设置' },
				]}
				style={styles.tabBar}
			/>
			{tab === 'records' ? (
				<FlatList
					data={filtered}
					keyExtractor={(item, index) =>
						`${item.at}-${item.from?.id ?? ''}-${item.to?.id ?? ''}-${index}`
					}
					contentContainerStyle={[
						styles.listContent,
						{ paddingBottom: insets.bottom + (haveTrack ? 90 : 24) },
					]}
					refreshing={refreshing}
					onRefresh={refresh}
					onEndReached={() => void loadMore()}
					onEndReachedThreshold={0.4}
					ListHeaderComponent={
						<>
							<View style={styles.kpiGrid}>
								<Kpi
									label='过渡总数'
									value={String(kpi.total)}
									hint={
										kpi.total > kpi.window
											? `统计最近 ${kpi.window} 次`
											: undefined
									}
									theme={theme}
								/>
								<Kpi
									label='完成率'
									value={pct(kpi.done, kpi.window)}
									hint={`${kpi.done} / ${kpi.window}`}
									theme={theme}
								/>
								<Kpi
									label='对拍率'
									value={pct(kpi.beats, kpi.done)}
									hint={`${kpi.beats} / ${kpi.done}`}
									theme={theme}
								/>
								<Kpi
									label='平均对齐'
									value={fmt(kpi.align, 1)}
									hint={kpi.align == null ? '无数据' : '越小越好'}
									theme={theme}
								/>
							</View>
							<ScrollView
								horizontal
								showsHorizontalScrollIndicator={false}
								contentContainerStyle={styles.filters}
							>
								<Chip
									compact
									selected={filter === 'all'}
									onPress={() => setFilter('all')}
								>
									{`全部 ${kpi.total}`}
								</Chip>
								{FILTERS.map((f) => (
									<Chip
										key={f}
										compact
										selected={filter === f}
										onPress={() => setFilter(f)}
									>
										{`${OUTCOME_LABELS[f]} ${counts?.outcomes[f] ?? 0}`}
									</Chip>
								))}
							</ScrollView>
							<Text
								variant='bodySmall'
								style={[styles.hint, { color: theme.colors.onSurfaceVariant }]}
							>
								点按展开详情，长按复制单条，下拉刷新
							</Text>
						</>
					}
					ListEmptyComponent={
						loading ? (
							<ActivityIndicator style={styles.empty} />
						) : (
							<Text
								variant='bodyMedium'
								style={[styles.empty, { color: theme.colors.onSurfaceVariant }]}
							>
								{Platform.OS === 'android'
									? '还没有过渡记录'
									: '仅 Android 支持'}
							</Text>
						)
					}
					ListFooterComponent={
						loadingMore ? (
							<ActivityIndicator style={styles.footer} />
						) : !hasMore && records.length > 0 ? (
							<Text
								variant='bodySmall'
								style={[
									styles.footerText,
									{ color: theme.colors.onSurfaceVariant },
								]}
							>
								已经到底了
							</Text>
						) : undefined
					}
					renderItem={({ item }) => (
						<RecordItem
							record={item}
							theme={theme}
						/>
					)}
				/>
			) : null}
			{tab === 'stats' ? (
				<ScrollView
					contentContainerStyle={[
						styles.scroll,
						{ paddingBottom: insets.bottom + (haveTrack ? 90 : 24) },
					]}
				>
					<Stats
						records={statsRecords}
						totalCount={kpi.total}
						theme={theme}
					/>
				</ScrollView>
			) : null}
			{tab === 'analysis' ? (
				<ScrollView
					contentContainerStyle={[
						styles.scroll,
						{ paddingBottom: insets.bottom + (haveTrack ? 90 : 24) },
					]}
				>
					<SoundProfileCard
						track={track}
						profile={profile}
						titles={titles}
						theme={theme}
					/>
					<AnalysisCacheCard
						stats={cache}
						theme={theme}
						onClear={() => void clearCache()}
					/>
				</ScrollView>
			) : null}
			{tab === 'settings' ? (
				<ScrollView
					contentContainerStyle={[
						styles.scroll,
						{ paddingBottom: insets.bottom + (haveTrack ? 90 : 24) },
					]}
				>
					<Card
						title='过渡设置'
						icon='tune-variant'
						theme={theme}
					>
						<SwitchRow
							label='跳过无拍前奏'
							description='让下一首从拍子可信处开始'
							value={autoMixIntroSkip}
							onChange={(value) => {
								Orpheus.autoMixIntroSkipEnabled = value
								setAutoMixIntroSkip(value)
							}}
							theme={theme}
						/>
					</Card>
					<Card
						title='过渡方式偏好'
						icon='tune'
						theme={theme}
						right={
							<Pressable onPress={resetBias}>
								<Text
									variant='labelMedium'
									style={{ color: theme.colors.primary }}
								>
									恢复默认
								</Text>
							</Pressable>
						}
					>
						{BIAS_MODES.map((mode) => (
							<BiasRow
								key={mode.key}
								label={mode.label}
								level={bias[mode.key] ?? 0}
								onChange={(level) => setBiasLevel(mode.key, level)}
								theme={theme}
							/>
						))}
						<Text
							variant='bodySmall'
							style={{ color: theme.colors.onSurfaceVariant }}
						>
							调高只会提高该过渡方式在模型最终输出的分数，并不保证会一定选择。
						</Text>
					</Card>
					<Card
						title='过渡后评价'
						subtitle='每次过渡完成后弹一张卡片'
						icon='comment-quote-outline'
						theme={theme}
					>
						<SwitchRow
							label='启用评价'
							description='选择写入离线文件，方便后期反馈给开发者帮助优化智能过渡'
							value={feedbackEnabled ?? false}
							onChange={setFeedbackEnabled}
							theme={theme}
						/>
					</Card>
				</ScrollView>
			) : null}
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	tabBar: {
		marginHorizontal: 16,
		marginBottom: 8,
	},
	scroll: {
		paddingHorizontal: 16,
		paddingTop: 4,
		width: '100%',
		maxWidth: MAX_WIDTH.content,
		alignSelf: 'center',
		gap: 12,
	},
	listContent: {
		paddingHorizontal: 16,
		width: '100%',
		maxWidth: MAX_WIDTH.content,
		alignSelf: 'center',
	},
	stack: {
		gap: 12,
	},
	card: {
		borderRadius: 18,
		borderWidth: StyleSheet.hairlineWidth,
		padding: 14,
		gap: 10,
	},
	cardHeader: {
		flexDirection: 'row',
		alignItems: 'flex-start',
		gap: 8,
	},
	cardHeaderText: {
		flex: 1,
		gap: 2,
	},
	cardTitleRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
	},
	kpiGrid: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 8,
		paddingTop: 4,
	},
	kpi: {
		flexBasis: '47%',
		flexGrow: 1,
		borderRadius: 16,
		paddingHorizontal: 12,
		paddingVertical: 10,
		gap: 1,
	},
	metricGrid: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 8,
	},
	metric: {
		flexBasis: '47%',
		flexGrow: 1,
		borderRadius: 14,
		paddingHorizontal: 10,
		paddingVertical: 8,
		gap: 1,
	},
	num: {
		fontVariant: ['tabular-nums'],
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
	countRow: {
		gap: 5,
		paddingVertical: 3,
	},
	countTop: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		gap: 8,
	},
	countLabel: {
		flex: 1,
	},
	barTrack: {
		height: 4,
		borderRadius: 2,
		overflow: 'hidden',
	},
	barFill: {
		height: 4,
		borderRadius: 2,
	},
	divider: {
		marginVertical: 2,
	},
	switchRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
		paddingVertical: 6,
	},
	switchText: {
		flex: 1,
		gap: 2,
	},
	biasRow: {
		gap: 6,
		paddingVertical: 4,
	},
	biasLevels: {
		flexDirection: 'row',
		gap: 4,
	},
	biasPill: {
		flex: 1,
		alignItems: 'center',
		borderRadius: 8,
		paddingVertical: 6,
	},
	filters: {
		flexDirection: 'row',
		gap: 6,
		paddingVertical: 10,
	},
	hint: {
		paddingBottom: 8,
	},
	recordPressable: {
		borderRadius: 16,
		overflow: 'hidden',
		marginBottom: 8,
	},
	recordCard: {
		borderRadius: 16,
		borderWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 12,
		paddingVertical: 10,
		gap: 4,
	},
	recordHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
	},
	recordTitle: {
		flex: 1,
	},
	dot: {
		width: 8,
		height: 8,
		borderRadius: 4,
	},
	detail: {
		marginTop: 8,
		paddingTop: 8,
		borderTopWidth: StyleSheet.hairlineWidth,
		gap: 2,
	},
	empty: {
		paddingVertical: 32,
		textAlign: 'center',
	},
	footer: {
		paddingVertical: 16,
	},
	footerText: {
		paddingVertical: 16,
		textAlign: 'center',
	},
	settingsNote: {
		paddingHorizontal: 4,
	},
})
