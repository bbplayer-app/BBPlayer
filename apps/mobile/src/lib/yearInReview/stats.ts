import dayjs from 'dayjs'
import { sql } from 'drizzle-orm'

import defaultDb from '@/lib/db/db'

type Db = typeof defaultDb

export interface YearTrackStat {
	trackId: number
	uniqueKey: string
	title: string
	coverUrl: string | null
	artistName: string | null
	playCount: number
	/** 秒 */
	duration: number
	firstPlayedAt: number
}

export interface YearArtistStat {
	artistId: number
	name: string
	avatarUrl: string | null
	/** B 站 UP 主的 mid；本地歌手为 null */
	bilibiliMid: number | null
	/** 秒 */
	duration: number
	trackCount: number
}

export interface YearInReview {
	year: number
	/** 秒 */
	totalDuration: number
	playCount: number
	trackCount: number
	artistCount: number
	completedCount: number
	activeDays: number
	longestStreak: number
	/** 每天的播放次数，key 为本地日期 YYYY-MM-DD */
	daily: Record<string, number>
	busiestDay: { date: string; duration: number } | null
	/** 0-23 点的播放次数 */
	hourly: number[]
	/** 0 = 周日 … 6 = 周六，按收听秒数 */
	weekday: number[]
	/** 最晚的一次收听（凌晨 5 点前算前一天的深夜） */
	latestNight: { startTime: number; title: string } | null
	firstPlay: {
		startTime: number
		title: string
		artistName: string | null
	} | null
	topTracks: YearTrackStat[]
	topArtists: YearArtistStat[]
	newTrackCount: number
	favoriteNewTrack: YearTrackStat | null
	/** 秒 */
	newPlaylistCount: number
}

const localDate = (column: string) =>
	sql.raw(`date(${column} / 1000, 'unixepoch', 'localtime')`)

const localHour = (column: string) =>
	sql.raw(
		`CAST(strftime('%H', ${column} / 1000, 'unixepoch', 'localtime') AS INTEGER)`,
	)

interface TrackRow {
	trackId: number
	uniqueKey: string
	title: string
	coverUrl: string | null
	artistName: string | null
	playCount: number
	duration: number | null
	firstPlayedAt: number
}

const toTrackStat = (row: TrackRow): YearTrackStat => ({
	...row,
	playCount: row.playCount,
	duration: row.duration ?? 0,
	firstPlayedAt: row.firstPlayedAt,
})

/** 计算最长连续收听天数，dates 需为升序的本地日期字符串。 */
export function longestStreak(dates: string[]): number {
	let best = 0
	let current = 0
	let prev: dayjs.Dayjs | null = null

	for (const date of dates) {
		const day = dayjs(date)
		current = prev && day.diff(prev, 'day') === 1 ? current + 1 : 1
		best = Math.max(best, current)
		prev = day
	}

	return best
}

/**
 * 汇总某一年的本地收听数据。所有数据都来自本机的 play_history，
 * 被删除的歌曲会级联删除播放记录，因此不会计入。
 */
export async function computeYearInReview(
	year: number,
	db: Db = defaultDb,
): Promise<YearInReview> {
	const from = dayjs().year(year).startOf('year').valueOf()
	const to = dayjs().year(year).endOf('year').valueOf()
	const inYear = sql`ph.start_time BETWEEN ${from} AND ${to}`

	const [summary] = await db.all<{
		totalDuration: number | null
		playCount: number
		trackCount: number
		artistCount: number
		completedCount: number | null
	}>(sql`
		SELECT
			SUM(ph.duration_played) AS totalDuration,
			COUNT(*) AS playCount,
			COUNT(DISTINCT ph.track_id) AS trackCount,
			COUNT(DISTINCT t.artist_id) AS artistCount,
			SUM(ph.completed) AS completedCount
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		WHERE ${inYear}
	`)

	const dailyRows = await db.all<{
		date: string
		plays: number
		duration: number
	}>(sql`
		SELECT ${localDate('ph.start_time')} AS date, COUNT(*) AS plays, SUM(ph.duration_played) AS duration
		FROM play_history ph
		WHERE ${inYear}
		GROUP BY date
		ORDER BY date
	`)

	const daily: Record<string, number> = {}
	let busiestDay: YearInReview['busiestDay'] = null

	for (const row of dailyRows) {
		daily[row.date] = row.plays
		const duration = row.duration

		if (!busiestDay || duration > busiestDay.duration) {
			busiestDay = { date: row.date, duration }
		}
	}

	const hourly = Array.from({ length: 24 }, () => 0)

	for (const row of await db.all<{ hour: number; plays: number }>(sql`
		SELECT ${localHour('ph.start_time')} AS hour, COUNT(*) AS plays
		FROM play_history ph
		WHERE ${inYear}
		GROUP BY hour
	`)) {
		hourly[row.hour] = row.plays
	}

	const weekday = Array.from({ length: 7 }, () => 0)

	for (const row of await db.all<{ day: number; duration: number }>(sql`
		SELECT CAST(strftime('%w', ph.start_time / 1000, 'unixepoch', 'localtime') AS INTEGER) AS day,
			SUM(ph.duration_played) AS duration
		FROM play_history ph
		WHERE ${inYear}
		GROUP BY day
	`)) {
		weekday[row.day] = row.duration
	}

	// 把一天的起点挪到早上 5 点，这样凌晨 4 点比晚上 11 点更“晚”
	const [latest] = await db.all<{ startTime: number; title: string }>(sql`
		SELECT ph.start_time AS startTime, t.title AS title
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		WHERE ${inYear}
		ORDER BY ((${localHour('ph.start_time')} + 19) % 24) * 60
			+ CAST(strftime('%M', ph.start_time / 1000, 'unixepoch', 'localtime') AS INTEGER) DESC
		LIMIT 1
	`)

	const [first] = await db.all<{
		startTime: number
		title: string
		artistName: string | null
	}>(sql`
		SELECT ph.start_time AS startTime, t.title AS title, a.name AS artistName
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		LEFT JOIN artists a ON a.id = t.artist_id
		WHERE ${inYear}
		ORDER BY ph.start_time ASC
		LIMIT 1
	`)

	const trackStatsSql = (
		extraWhere: ReturnType<typeof sql>,
		limit: number,
	) => sql`
		SELECT
			t.id AS trackId,
			t.unique_key AS uniqueKey,
			t.title AS title,
			t.cover_url AS coverUrl,
			a.name AS artistName,
			COUNT(*) AS playCount,
			SUM(ph.duration_played) AS duration,
			MIN(ph.start_time) AS firstPlayedAt
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		LEFT JOIN artists a ON a.id = t.artist_id
		WHERE ${inYear} ${extraWhere}
		GROUP BY t.id
		ORDER BY playCount DESC, duration DESC
		LIMIT ${limit}
	`

	const topTracks = (await db.all<TrackRow>(trackStatsSql(sql``, 5))).map(
		toTrackStat,
	)

	const newTrackFilter = sql`AND t.created_at BETWEEN ${from} AND ${to}`
	const [favoriteNew] = await db.all<TrackRow>(trackStatsSql(newTrackFilter, 1))

	const topArtists = (
		await db.all<{
			artistId: number
			name: string
			avatarUrl: string | null
			bilibiliMid: number | null
			duration: number
			trackCount: number
		}>(sql`
		SELECT a.id AS artistId, a.name AS name, a.avatar_url AS avatarUrl,
			CASE WHEN a.source = 'bilibili' THEN CAST(a.remote_id AS INTEGER) END AS bilibiliMid,
			SUM(ph.duration_played) AS duration, COUNT(DISTINCT t.id) AS trackCount
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		JOIN artists a ON a.id = t.artist_id
		WHERE ${inYear}
		GROUP BY a.id
		ORDER BY duration DESC
		LIMIT 5
	`)
	).map((row) => ({
		...row,
		duration: row.duration,
		trackCount: row.trackCount,
	}))

	// 只算今年加入、并且今年真的听过的歌；导入歌单时一次加入的大量歌曲不算“认识”
	const [newTracks] = await db.all<{ total: number }>(sql`
		SELECT COUNT(DISTINCT t.id) AS total
		FROM play_history ph
		JOIN tracks t ON t.id = ph.track_id
		WHERE ${inYear} ${newTrackFilter}
	`)

	const [newPlaylists] = await db.all<{ total: number }>(sql`
		SELECT COUNT(*) AS total FROM playlists p
		WHERE p.type = 'local' AND p.created_at BETWEEN ${from} AND ${to}
	`)

	return {
		year,
		totalDuration: summary?.totalDuration ?? 0,
		playCount: summary?.playCount ?? 0,
		trackCount: summary?.trackCount ?? 0,
		artistCount: summary?.artistCount ?? 0,
		completedCount: summary?.completedCount ?? 0,
		activeDays: dailyRows.length,
		longestStreak: longestStreak(dailyRows.map((row) => row.date)),
		daily,
		busiestDay,
		hourly,
		weekday,
		latestNight: latest
			? { startTime: latest.startTime, title: latest.title }
			: null,
		firstPlay: first ? { ...first, startTime: first.startTime } : null,
		topTracks,
		topArtists,
		newTrackCount: newTracks?.total ?? 0,
		favoriteNewTrack: favoriteNew ? toTrackStat(favoriteNew) : null,
		newPlaylistCount: newPlaylists?.total ?? 0,
	}
}

/** 收听时段标签，按播放最集中的时段给出 */
export function listenerPersona(hourly: number[]) {
	const buckets = [
		{
			label: '一只早起鸟',
			icon: 'weather-sunset-up',
			range: '早上 5 点到 9 点',
			hours: [5, 6, 7, 8],
		},
		{
			label: '白日派',
			icon: 'white-balance-sunny',
			range: '上午 9 点到下午 5 点',
			hours: [9, 10, 11, 12, 13, 14, 15, 16],
		},
		{
			label: '黄昏派',
			icon: 'weather-sunset',
			range: '下午 5 点到晚上 9 点',
			hours: [17, 18, 19, 20],
		},
		{
			label: '一只夜猫子',
			icon: 'weather-night',
			range: '晚上 9 点到凌晨 5 点',
			hours: [21, 22, 23, 0, 1, 2, 3, 4],
		},
	]

	const scored = buckets.map((bucket) => ({
		...bucket,
		// 按每小时平均，避免时段长度不同带来的偏差
		score:
			bucket.hours.reduce((acc, h) => acc + (hourly[h] ?? 0), 0) /
			bucket.hours.length,
	}))

	scored.sort((a, b) => b.score - a.score)
	const { label, icon, range } = scored[0]

	return { label, icon, range }
}

/** 首页横幅只要总时长，单独一条聚合查询，不跑整份报告 */
export async function getYearListenSummary(year: number, db: Db = defaultDb) {
	const from = dayjs().year(year).startOf('year').valueOf()
	const to = dayjs().year(year).endOf('year').valueOf()

	const [row] = await db.all<{
		totalDuration: number | null
		playCount: number
	}>(sql`
		SELECT SUM(duration_played) AS totalDuration, COUNT(*) AS playCount
		FROM play_history
		WHERE start_time BETWEEN ${from} AND ${to}
	`)

	return {
		totalDuration: row?.totalDuration ?? 0,
		playCount: row?.playCount ?? 0,
	}
}

/** 11 月起看今年的报告，之前看去年的 */
export function reviewYear(now = dayjs()): number {
	return now.month() >= 10 ? now.year() : now.year() - 1
}
