import dayjs from 'dayjs'
import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { StyleSheet, useWindowDimensions, View } from 'react-native'
import { Icon, Text } from 'react-native-paper'
import Animated, { FadeIn } from 'react-native-reanimated'

import { useOtherUserInfo } from '@/hooks/queries/bilibili/user'
import { artistService } from '@/lib/services/artistService'
import {
	listenerPersona,
	type YearArtistStat,
	type YearInReview,
} from '@/lib/yearInReview/stats'
import { resolveTrackCover } from '@/utils/imageUrl'

import {
	formatHours,
	formatListenTime,
	makeStyles,
	usePalette,
	WEEKDAY_NAMES,
} from './palette'
import { CountUp, focusIn, GrowBar, GrowLine, Reveal } from './parts'
import { type TitleMode, useDisplayTitle } from './titleMode'

export interface PageProps {
	data: YearInReview
}

function Label({ children }: { children: string }) {
	const styles = usePageStyles()

	return <Text style={styles.label}>{children}</Text>
}

function Cover({
	uniqueKey,
	coverUrl,
	size,
	radius = 10,
}: {
	uniqueKey: string
	coverUrl: string | null
	size: number
	radius?: number
}) {
	const styles = usePageStyles()

	return (
		<Image
			source={resolveTrackCover(uniqueKey, coverUrl) ?? undefined}
			style={[
				styles.cover,
				{ width: size, height: size, borderRadius: radius },
			]}
			contentFit='cover'
			recyclingKey={uniqueKey}
		/>
	)
}

const TITLE_MODES: { mode: TitleMode; label: string }[] = [
	{ mode: 'clean', label: '精简' },
	{ mode: 'full', label: '完整' },
]

export function CoverPage({
	data,
	onStart,
	titleMode,
	onTitleModeChange,
}: PageProps & {
	onStart: () => void
	titleMode: TitleMode
	onTitleModeChange: (mode: TitleMode) => void
}) {
	const styles = usePageStyles()

	const first = data.firstPlay ? dayjs(data.firstPlay.startTime) : null

	return (
		<View style={styles.page}>
			<View style={styles.spacer} />
			<Reveal order={0}>
				<Text style={styles.coverYear}>{data.year}</Text>
			</Reveal>
			<Reveal order={1}>
				<Text style={styles.display}>
					{'这一年，\n你在 BBPlayer\n听过的歌'}
				</Text>
			</Reveal>
			{first && (
				<Reveal order={2}>
					<Text style={styles.body}>
						{`从 ${first.format('M 月 D 日')}的第一首，到昨晚的最后一首。`}
					</Text>
				</Reveal>
			)}
			<View style={styles.spacer} />
			<Reveal order={3}>
				<Text
					testID='year-in-review-start'
					style={styles.startButton}
					onPress={onStart}
				>
					开始回顾
				</Text>
				<View style={styles.coverFooter}>
					<Text style={styles.caption}>数据仅保存在本机</Text>
					<View style={styles.titleModeRow}>
						<Text style={styles.caption}>歌名</Text>
						{TITLE_MODES.map((option) => {
							const selected = option.mode === titleMode

							return (
								<Text
									key={option.mode}
									testID={`year-in-review-title-${option.mode}`}
									style={[
										styles.titleModeOption,
										selected && styles.titleModeOptionSelected,
									]}
									onPress={() => onTitleModeChange(option.mode)}
								>
									{option.label}
								</Text>
							)
						})}
					</View>
				</View>
			</Reveal>
		</View>
	)
}

interface HeatColumn {
	key: string
	/** 这一列里如果有某个月的 1 号，记下月份，用作刻度 */
	month: number | null
	cells: { key: string; level: number }[]
}

/** 按周排成列，上半年和下半年各一行，格子比一整行放得大 */
function buildHeatRows(data: YearInReview) {
	const start = dayjs().year(data.year).startOf('year')
	const days = start.endOf('year').diff(start, 'day') + 1
	const max = Math.max(1, ...Object.values(data.daily))
	const rows: HeatColumn[][] = [[], []]
	let column: HeatColumn | null = null
	let half = 0

	for (let i = 0; i < days; i++) {
		const day = start.add(i, 'day')

		// 7 月 1 日另起一行；每周日开新列
		if (day.month() === 6 && day.date() === 1) {
			half = 1
			column = null
		}

		if (!column || day.day() === 0) {
			column = {
				key: day.format('YYYY-MM-DD'),
				month: null,
				// 不满一周的列，在前面补空格子
				cells: Array.from({ length: day.day() }, (_, r) => ({
					key: `pad-${r}`,
					level: -1,
				})),
			}
			rows[half].push(column)
		}

		if (day.date() === 1) column.month = day.month() + 1
		const date = day.format('YYYY-MM-DD')

		column.cells.push({ key: date, level: (data.daily[date] ?? 0) / max })
	}

	return rows
}

const HEAT_GAP = 3

/** 两行热力图里除格子以外的固定高度：行内间隙、月份刻度、两行之间的间距 */
const HEAT_CHROME = 2 * (6 * HEAT_GAP) + 2 * (4 + 14) + 10

function Heatmap({ data, maxHeight }: PageProps & { maxHeight: number }) {
	const styles = usePageStyles()
	const palette = usePalette()

	const rows = buildHeatRows(data)
	const columns = Math.max(...rows.map((row) => row.length))
	// 屏幕矮的时候按高度反推宽度，格子缩小但保持正方形，不会被截掉
	const cell = Math.max(2, (maxHeight - HEAT_CHROME) / 14)
	const width = cell * columns + HEAT_GAP * (columns - 1)

	return (
		<View style={[styles.heatmap, { maxWidth: width }]}>
			{rows.map((row, r) => (
				<View
					key={row[0]?.key ?? r}
					style={styles.heatBlock}
				>
					<View style={styles.heatRow}>
						{row.map((col, c) => (
							<Animated.View
								key={col.key}
								entering={FadeIn.delay(480 + r * 160 + c * 10).duration(240)}
								style={styles.heatCol}
							>
								{col.cells.map(({ key, level }) => (
									<View
										key={key}
										style={[
											styles.heatCell,
											level < 0 && styles.heatCellPad,
											level > 0 && {
												backgroundColor: palette.primary,
												opacity: 0.22 + level * 0.78,
											},
										]}
									/>
								))}
							</Animated.View>
						))}
						{/* 列数不齐时补位，保持两行格子一样大 */}
						{Array.from({ length: columns - row.length }, (_, i) => (
							<View
								key={`fill-${row.length + i}`}
								style={styles.heatCol}
							/>
						))}
					</View>
					<View style={styles.heatMonths}>
						{row.map((col, c) =>
							col.month ? (
								<Text
									key={col.key}
									style={[
										styles.heatMonth,
										{ left: `${(c / columns) * 100}%` },
									]}
								>
									{`${col.month} 月`}
								</Text>
							) : null,
						)}
					</View>
				</View>
			))}
		</View>
	)
}

/** 热力图上方「xx / 365 天在听歌」那一行加上间距 */
const HEAT_HEADER = 24 + 12

export function TotalPage({ data }: PageProps) {
	const styles = usePageStyles()

	const time = formatListenTime(data.totalDuration)
	const yearStart = dayjs().year(data.year).startOf('year')
	const yearDays = yearStart.endOf('year').diff(yearStart, 'day') + 1

	const [heatHeight, setHeatHeight] = useState(0)

	const stats = [
		{ value: data.playCount, label: '次播放' },
		{ value: data.trackCount, label: '首歌' },
		{ value: data.artistCount, label: '位 UP 主' },
	]

	return (
		<View style={styles.page}>
			<Reveal order={0}>
				<Text style={styles.lead}>这一年你一共听了</Text>
			</Reveal>
			<Reveal
				order={1}
				style={styles.bigRow}
			>
				<CountUp
					value={time.value}
					delay={160}
					style={styles.bigNumber}
				/>
				<Text style={styles.bigUnit}>{time.unit}</Text>
			</Reveal>
			<Reveal order={2}>
				<Text style={styles.body}>
					{`相当于不眠不休听了 ${(data.totalDuration / 86400).toFixed(1)} 天。`}
				</Text>
			</Reveal>
			<Reveal
				order={3}
				style={styles.statRow}
			>
				{stats.map(({ value, label }, i) => (
					<View
						key={label}
						style={[styles.stat, i > 0 && styles.statDivided]}
					>
						<CountUp
							value={value}
							delay={360}
							style={styles.statValue}
						/>
						<Text style={styles.caption}>{label}</Text>
					</View>
				))}
			</Reveal>
			<View
				style={styles.heatArea}
				onLayout={(event) => setHeatHeight(event.nativeEvent.layout.height)}
			>
				<Reveal order={4}>
					<View style={styles.sectionHeader}>
						<Text style={styles.sectionTitle}>
							<Text style={styles.accent}>{data.activeDays}</Text>
							{` / ${yearDays} 天在听歌`}
						</Text>
						<Text
							style={styles.caption}
						>{`最长连续 ${data.longestStreak} 天`}</Text>
					</View>
				</Reveal>
				{heatHeight > 0 && (
					<Heatmap
						data={data}
						maxHeight={heatHeight - HEAT_HEADER}
					/>
				)}
			</View>
		</View>
	)
}

export function TopTracksPage({ data }: PageProps) {
	const styles = usePageStyles()
	const palette = usePalette()

	const [top, ...rest] = data.topTracks

	const getTitle = useDisplayTitle()
	const { height } = useWindowDimensions()

	if (!top) return null
	const title = getTitle(top.title)
	// 360×640 这类矮屏上大封面会把第 5 名挤出屏幕
	const short = height < 720

	return (
		<View style={styles.page}>
			<Reveal order={0}>
				<Label>年度歌曲</Label>
			</Reveal>
			<Animated.View entering={focusIn(120)}>
				<Cover
					uniqueKey={top.uniqueKey}
					coverUrl={top.coverUrl}
					size={short ? 136 : 208}
					radius={short ? 12 : 16}
				/>
			</Animated.View>
			<Reveal
				order={3}
				style={styles.heroText}
			>
				<Text
					style={title.cleaned ? styles.heroTitle : styles.heroTitleLong}
					numberOfLines={title.cleaned ? 2 : 3}
				>
					{title.text}
				</Text>
				<Text style={styles.body}>
					{top.artistName ?? '未知 UP 主'}
					<Text style={styles.accent}>{`  ${top.playCount} 次`}</Text>
					{` · ${formatHours(top.duration)}`}
				</Text>
			</Reveal>
			<View style={styles.spacer} />
			<View style={styles.list}>
				{rest.map((track, i) => (
					<Reveal
						key={track.trackId}
						order={4 + i * 0.6}
						style={styles.listRow}
					>
						<Text style={styles.rank}>{i + 2}</Text>
						<Cover
							uniqueKey={track.uniqueKey}
							coverUrl={track.coverUrl}
							size={short ? 36 : 44}
							radius={6}
						/>
						<View style={styles.flex}>
							<View style={styles.rowHeader}>
								<Text
									style={[styles.rowTitle, styles.flex]}
									numberOfLines={1}
								>
									{getTitle(track.title).text}
								</Text>
								<Text style={styles.rowValue}>{`${track.playCount} 次`}</Text>
							</View>
							<GrowLine
								ratio={track.playCount / top.playCount}
								delay={620 + i * 60}
								color={palette.primary}
								thickness={2}
							/>
							<Text
								style={styles.caption}
								numberOfLines={1}
							>
								{track.artistName ?? ''}
							</Text>
						</View>
					</Reveal>
				))}
			</View>
		</View>
	)
}

/** 数据库里没存头像的 UP 主，现查一次 B 站并写回，下次就不用再查 */
function ArtistAvatar({ artist }: { artist: YearArtistStat }) {
	const styles = usePageStyles()

	const needsFetch = !artist.avatarUrl && artist.bilibiliMid !== null

	const { data: info } = useOtherUserInfo(
		needsFetch ? (artist.bilibiliMid ?? 0) : 0,
	)

	const avatarUrl = artist.avatarUrl ?? info?.face ?? null

	useEffect(() => {
		if (!needsFetch || !info?.face) return

		void artistService.updateArtist(artist.artistId, { avatarUrl: info.face })
	}, [artist.artistId, info?.face, needsFetch])

	if (!avatarUrl) {
		return (
			<View style={[styles.avatar, styles.avatarFallback]}>
				<Text style={styles.avatarLetter}>{artist.name.slice(0, 1)}</Text>
			</View>
		)
	}

	return (
		<Image
			source={avatarUrl}
			style={styles.avatar}
			transition={300}
		/>
	)
}

export function TopArtistsPage({ data }: PageProps) {
	const styles = usePageStyles()
	const palette = usePalette()

	const [top, ...rest] = data.topArtists

	if (!top) return null
	const max = top.duration || 1

	return (
		<View style={styles.page}>
			<Reveal order={0}>
				<Label>年度 UP 主</Label>
			</Reveal>
			<Animated.View entering={focusIn(120)}>
				<ArtistAvatar artist={top} />
			</Animated.View>
			<Reveal order={3}>
				<Text style={styles.headline}>
					{'你陪 '}
					<Text style={styles.accent}>{top.name}</Text>
					{`\n度过了 ${formatHours(top.duration)}`}
				</Text>
				<Text style={styles.body}>{`听了 TA 的 ${top.trackCount} 首歌`}</Text>
			</Reveal>
			<View style={styles.spacer} />
			<View style={styles.list}>
				{rest.map((artist, i) => (
					<Reveal
						key={artist.artistId}
						order={4 + i * 0.6}
						style={styles.artistRow}
					>
						<View style={styles.rowHeader}>
							<Text style={styles.rank}>{i + 2}</Text>
							<Text
								style={[styles.rowTitle, styles.flex]}
								numberOfLines={1}
							>
								{artist.name}
							</Text>
							<Text style={styles.rowValueDim}>
								{formatHours(artist.duration)}
							</Text>
						</View>
						<GrowLine
							ratio={artist.duration / max}
							delay={620 + i * 60}
							color={palette.tertiary}
							thickness={2}
						/>
					</Reveal>
				))}
			</View>
		</View>
	)
}

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
const CHART_HEIGHT = 168

export function TimePage({ data }: PageProps) {
	const styles = usePageStyles()
	const palette = usePalette()

	const persona = listenerPersona(data.hourly)
	const maxHour = Math.max(1, ...data.hourly)
	const peakHour = data.hourly.indexOf(maxHour)
	const topWeekday = data.weekday.indexOf(Math.max(...data.weekday))
	const latest = data.latestNight ? dayjs(data.latestNight.startTime) : null

	const extras = [
		data.busiestDay &&
			`听得最多的一天是 ${dayjs(data.busiestDay.date).format('M 月 D 日')}，${formatHours(data.busiestDay.duration)}`,
		`一周里你最常在${WEEKDAY_NAMES[topWeekday]}听歌`,
	].filter(Boolean)

	return (
		<View style={styles.page}>
			<Reveal order={0}>
				<View style={styles.personaRow}>
					<Icon
						source={persona.icon}
						size={18}
						color={palette.primary}
					/>
					<Label>听歌时间</Label>
				</View>
				<Text style={styles.headline}>
					{'你是\n'}
					<Text style={styles.accent}>{persona.label}</Text>
				</Text>
				<Text
					style={styles.body}
				>{`${persona.range}，是你听得最多的时候`}</Text>
			</Reveal>
			<View style={styles.spacer} />
			<Reveal order={2}>
				<View style={styles.hourChart}>
					{HOURS.map((hour) => {
						const isPeak = hour === peakHour

						return (
							<View
								key={hour}
								style={styles.hourSlot}
							>
								{isPeak && (
									<Animated.Text
										entering={FadeIn.delay(820).duration(300)}
										style={styles.peakLabel}
										numberOfLines={1}
									>
										{`${hour} 点`}
									</Animated.Text>
								)}
								<GrowBar
									ratio={data.hourly[hour] / maxHour}
									delay={260 + hour * 18}
									height={CHART_HEIGHT}
									color={isPeak ? palette.primary : palette.primaryContainer}
								/>
							</View>
						)
					})}
				</View>
				<View style={styles.axis}>
					{['0', '6', '12', '18', '23 点'].map((label) => (
						<Text
							key={label}
							style={styles.caption}
						>
							{label}
						</Text>
					))}
				</View>
			</Reveal>
			<Reveal
				order={5}
				style={styles.factRow}
			>
				{latest && (
					<View style={styles.fact}>
						<Text style={styles.factValue}>{latest.format('HH:mm')}</Text>
						<Text style={styles.caption}>
							{`最晚的一次，${latest.format('M 月 D 日')}`}
						</Text>
					</View>
				)}
				<View style={[styles.fact, latest && styles.statDivided]}>
					<Text style={styles.factValue}>
						{data.longestStreak}
						<Text style={styles.factUnit}> 天</Text>
					</Text>
					<Text style={styles.caption}>最长连续听歌</Text>
				</View>
			</Reveal>
			<Reveal order={6}>
				{extras.map((line) => (
					<Text
						key={line}
						style={styles.body}
					>
						{line}
					</Text>
				))}
			</Reveal>
		</View>
	)
}

export function DiscoveryPage({ data }: PageProps) {
	const styles = usePageStyles()
	const palette = usePalette()

	const completion = data.playCount ? data.completedCount / data.playCount : 0
	const percent = Math.round(completion * 100)
	const fav = data.favoriteNewTrack
	const favIsTop = fav && fav.trackId === data.topTracks[0]?.trackId
	const getTitle = useDisplayTitle()

	return (
		<View style={styles.page}>
			<Reveal order={0}>
				<Label>听歌习惯</Label>
			</Reveal>
			<Reveal
				order={1}
				style={styles.bigRow}
			>
				<CountUp
					value={percent}
					delay={160}
					style={styles.bigNumber}
				/>
				<Text style={styles.bigUnit}>%</Text>
			</Reveal>
			<Reveal order={2}>
				<GrowLine
					ratio={completion}
					delay={160}
					duration={900}
					color={palette.primary}
					thickness={6}
				/>
				<Text style={styles.lead}>
					{completion >= 0.6
						? '的歌你都听到了最后一秒'
						: '的歌你听到了最后，其余的你跳过去找下一首心动'}
				</Text>
			</Reveal>
			<View style={styles.spacer} />
			<Reveal order={4}>
				<Text style={styles.sectionTitle}>
					{'今年认识了 '}
					<Text style={styles.accent}>{data.newTrackCount}</Text>
					{' 首新歌'}
					{data.newPlaylistCount > 0 &&
						`，新建了 ${data.newPlaylistCount} 个歌单`}
				</Text>
			</Reveal>
			<View style={styles.timeline}>
				{data.firstPlay && (
					<Reveal
						order={5}
						style={styles.timelineItem}
					>
						<View style={styles.timelineDot} />
						<View style={styles.flex}>
							<Text style={styles.caption}>
								{`${dayjs(data.firstPlay.startTime).format('M 月 D 日 HH:mm')} · 第一首歌`}
							</Text>
							<Text
								style={styles.rowTitle}
								numberOfLines={1}
							>
								{getTitle(data.firstPlay.title).text}
							</Text>
						</View>
					</Reveal>
				)}
				{fav && (
					<Reveal
						order={6}
						style={styles.timelineItem}
					>
						<View style={[styles.timelineDot, styles.timelineDotAccent]} />
						<View style={styles.flex}>
							<Text style={styles.caption}>
								{`${dayjs(fav.firstPlayedAt).format('M 月 D 日')} · 第一次听到`}
							</Text>
							<Text
								style={styles.rowTitle}
								numberOfLines={1}
							>
								{getTitle(fav.title).text}
							</Text>
							<Text style={styles.caption}>
								{favIsTop
									? `后来听了 ${fav.playCount} 次，成了你的年度歌曲`
									: `今年认识的新歌里你最爱它，听了 ${fav.playCount} 次`}
							</Text>
						</View>
					</Reveal>
				)}
			</View>
		</View>
	)
}

export const usePageStyles = makeStyles((palette) =>
	StyleSheet.create({
		page: {
			flex: 1,
			paddingHorizontal: 28,
			paddingTop: 8,
			paddingBottom: 12,
			gap: 16,
		},
		spacer: { flex: 1 },
		flex: { flex: 1, minWidth: 0 },
		label: {
			color: palette.textDim,
			fontSize: 14,
			fontWeight: '600',
		},
		coverYear: {
			color: palette.primary,
			fontSize: 72,
			lineHeight: 76,
			fontWeight: '900',
			letterSpacing: -3,
		},
		display: {
			color: palette.text,
			fontSize: 40,
			lineHeight: 50,
			fontWeight: '800',
		},
		headline: {
			color: palette.text,
			fontSize: 30,
			lineHeight: 40,
			fontWeight: '800',
		},
		lead: {
			color: palette.text,
			fontSize: 18,
			lineHeight: 26,
			fontWeight: '600',
			marginTop: 10,
		},
		accent: { color: palette.primary },
		body: {
			color: palette.textDim,
			fontSize: 15,
			lineHeight: 23,
			marginTop: 4,
		},
		caption: {
			color: palette.textDim,
			fontSize: 12,
			lineHeight: 17,
		},
		cover: {
			backgroundColor: palette.surfaceHigh,
			borderWidth: StyleSheet.hairlineWidth,
			borderColor: 'rgba(255,255,255,0.16)',
		},
		startButton: {
			backgroundColor: palette.primary,
			color: palette.onPrimary,
			textAlign: 'center',
			fontSize: 16,
			fontWeight: '700',
			paddingVertical: 16,
			borderRadius: 28,
			overflow: 'hidden',
		},
		coverFooter: {
			flexDirection: 'row',
			justifyContent: 'space-between',
			alignItems: 'center',
			marginTop: 14,
		},
		titleModeRow: { flexDirection: 'row', alignItems: 'center', gap: 2 },
		titleModeOption: {
			color: palette.textDim,
			fontSize: 12,
			paddingVertical: 4,
			paddingHorizontal: 8,
			borderRadius: 10,
			overflow: 'hidden',
		},
		titleModeOptionSelected: {
			color: palette.text,
			fontWeight: '700',
			backgroundColor: 'rgba(255,255,255,0.1)',
		},
		bigRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
		bigNumber: {
			color: palette.text,
			fontSize: 120,
			lineHeight: 124,
			fontWeight: '900',
			letterSpacing: -5,
		},
		bigUnit: {
			color: palette.text,
			fontSize: 26,
			fontWeight: '700',
			marginBottom: 22,
		},
		statRow: {
			flexDirection: 'row',
			marginTop: 8,
			paddingTop: 16,
			borderTopWidth: StyleSheet.hairlineWidth,
			borderTopColor: palette.hairline,
		},
		stat: { flex: 1, gap: 2 },
		statDivided: {
			paddingLeft: 16,
			borderLeftWidth: StyleSheet.hairlineWidth,
			borderLeftColor: palette.hairline,
		},
		statValue: {
			color: palette.text,
			fontSize: 24,
			fontWeight: '800',
		},
		sectionHeader: {
			flexDirection: 'row',
			justifyContent: 'space-between',
			alignItems: 'baseline',
		},
		sectionTitle: { color: palette.text, fontSize: 17, fontWeight: '700' },
		heatArea: { flex: 1, minHeight: 0, justifyContent: 'flex-end', gap: 12 },
		heatmap: { gap: 10, width: '100%' },
		heatBlock: { gap: 4 },
		heatRow: { flexDirection: 'row', gap: 3 },
		heatCol: { flex: 1, gap: 3 },
		heatCell: {
			aspectRatio: 1,
			borderRadius: 2,
			backgroundColor: palette.track,
		},
		heatCellPad: { backgroundColor: 'transparent' },
		heatMonths: { height: 14 },
		heatMonth: {
			position: 'absolute',
			color: palette.textDim,
			fontSize: 10,
		},
		heroText: { gap: 2 },
		heroTitle: {
			color: palette.text,
			fontSize: 32,
			lineHeight: 40,
			fontWeight: '800',
		},
		heroTitleLong: {
			color: palette.text,
			fontSize: 22,
			lineHeight: 30,
			fontWeight: '800',
		},
		list: { gap: 14 },
		listRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
		rowHeader: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
		artistRow: { gap: 8 },
		rank: {
			color: palette.textDim,
			fontSize: 14,
			fontWeight: '700',
			width: 14,
		},
		rowTitle: { color: palette.text, fontSize: 15, fontWeight: '600' },
		rowValue: { color: palette.primary, fontSize: 13, fontWeight: '700' },
		rowValueDim: { color: palette.textDim, fontSize: 13, fontWeight: '600' },
		avatar: {
			width: 148,
			height: 148,
			borderRadius: 74,
			backgroundColor: palette.surfaceHigh,
		},
		avatarFallback: {
			backgroundColor: palette.primaryContainer,
			alignItems: 'center',
			justifyContent: 'center',
		},
		avatarLetter: { color: palette.text, fontSize: 56, fontWeight: '800' },
		personaRow: {
			flexDirection: 'row',
			alignItems: 'center',
			gap: 6,
			marginBottom: 8,
		},
		hourChart: {
			flexDirection: 'row',
			alignItems: 'flex-end',
			height: CHART_HEIGHT + 22,
			gap: 3,
			marginBottom: 8,
		},
		hourSlot: {
			flex: 1,
			justifyContent: 'flex-end',
			alignItems: 'center',
			height: '100%',
		},
		peakLabel: {
			position: 'absolute',
			top: 0,
			width: 48,
			textAlign: 'center',
			color: palette.primary,
			fontSize: 12,
			fontWeight: '700',
		},
		axis: { flexDirection: 'row', justifyContent: 'space-between' },
		factRow: {
			flexDirection: 'row',
			paddingTop: 16,
			borderTopWidth: StyleSheet.hairlineWidth,
			borderTopColor: palette.hairline,
		},
		fact: { flex: 1, gap: 2 },
		factValue: {
			color: palette.text,
			fontSize: 40,
			lineHeight: 46,
			fontWeight: '800',
			letterSpacing: -1,
		},
		factUnit: { fontSize: 18, fontWeight: '700' },
		timeline: {
			gap: 18,
			marginLeft: 4,
			paddingLeft: 18,
			borderLeftWidth: StyleSheet.hairlineWidth,
			borderLeftColor: palette.hairline,
		},
		timelineItem: { flexDirection: 'row', gap: 12 },
		timelineDot: {
			position: 'absolute',
			left: -23,
			top: 4,
			width: 9,
			height: 9,
			borderRadius: 5,
			backgroundColor: palette.textDim,
		},
		timelineDotAccent: { backgroundColor: palette.primary },
	}),
)
