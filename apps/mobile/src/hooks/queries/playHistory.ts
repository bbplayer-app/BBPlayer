import type { InfiniteData } from '@tanstack/react-query'
import { count, sql } from 'drizzle-orm'

import {
	useTracedInfiniteQuery,
	useTracedQuery,
} from '@/hooks/utils/useTracedQuery'
import drizzleDb from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { trackService } from '@/lib/services/trackService'
import type { Track } from '@/types/core/media'

export const playHistoryKeys = {
	all: ['playHistory'] as const,
	heatmap: () => [...playHistoryKeys.all, 'heatmap'] as const,
	byDate: (date: string) => [...playHistoryKeys.all, 'byDate', date] as const,
	topPlayed: (days: number, limit: number) =>
		[...playHistoryKeys.all, 'topPlayed', days, limit] as const,
	timeline: (limit: number) =>
		[...playHistoryKeys.all, 'timeline', limit] as const,
}

/** 一次播放事件，保留原始順序所需的 startTime / id。 */
export interface PlayHistoryEvent {
	id: number
	startTime: number
	durationPlayed: number
	completed: boolean
	track: Track
}

export interface PlayHistoryCursor {
	startTime: number
	id: number
}

export interface PlayHistoryPage {
	items: PlayHistoryEvent[]
	nextCursor?: PlayHistoryCursor
}

async function fetchPlayHistoryHeatmap() {
	const result = await drizzleDb
		.select({
			date: sql<string>`date(${schema.playHistory.startTime} / 1000, 'unixepoch', 'localtime')`,
			count: count(),
		})
		.from(schema.playHistory)
		.groupBy(
			sql`date(${schema.playHistory.startTime} / 1000, 'unixepoch', 'localtime')`,
		)

	const data: Record<string, number> = {}
	result.forEach((row) => {
		if (row.date) {
			data[row.date] = row.count
		}
	})

	return data
}

export const usePlayHistoryHeatmap = () => {
	return useTracedQuery({
		span: { name: 'play_history.heatmap' },
		queryKey: playHistoryKeys.heatmap(),
		queryFn: fetchPlayHistoryHeatmap,
		networkMode: 'always',
		staleTime: 0,
	})
}

async function fetchPlayHistoryByDate(dateStr: string) {
	const historyRows = await drizzleDb.query.playHistory.findMany({
		where: {
			RAW: (ph, { sql: sqlFn }) => {
				return sqlFn`date(${ph.startTime} / 1000, 'unixepoch', 'localtime') = ${dateStr}`
			},
		},
		with: {
			track: {
				with: {
					artist: true,
					bilibiliMetadata: true,
					localMetadata: true,
				},
			},
		},
		orderBy: { startTime: 'desc' },
	})

	return historyRows
		.filter((row) => row.track !== null && row.track !== undefined)
		.map((row) => {
			const track = row.track as unknown as Track

			return {
				...track,
				historyId: row.id,
				playedAt: row.startTime,
			}
		})
}

export const usePlayHistoryByDate = (dateStr: string) => {
	return useTracedQuery({
		span: { name: 'play_history.by_date' },
		queryKey: playHistoryKeys.byDate(dateStr),
		queryFn: () => fetchPlayHistoryByDate(dateStr),
		enabled: !!dateStr,
		networkMode: 'always',
		staleTime: 0,
	})
}

async function fetchPlayHistoryPage(
	limit: number,
	cursor?: PlayHistoryCursor,
): Promise<PlayHistoryPage> {
	// Drizzle 1.0 rc 只要发现 where 这个 key 存在但值是 undefined 就会抛错，
	// 所以第一页（没有 cursor）必须完全不传 where，而不是传 undefined。
	const rows = cursor
		? await drizzleDb.query.playHistory.findMany({
				where: {
					RAW: (ph, { sql: sqlFn }) =>
						sqlFn`(${ph.startTime} < ${cursor.startTime}) OR (${ph.startTime} = ${cursor.startTime} AND ${ph.id} < ${cursor.id})`,
				},
				with: {
					track: {
						with: {
							artist: true,
							bilibiliMetadata: true,
							localMetadata: true,
						},
					},
				},
				// start_time 可能相同（同一毫秒内连续写入），用自增 id 保证严格且稳定的顺序。
				orderBy: { startTime: 'desc', id: 'desc' },
				limit: limit + 1,
			})
		: await drizzleDb.query.playHistory.findMany({
				with: {
					track: {
						with: {
							artist: true,
							bilibiliMetadata: true,
							localMetadata: true,
						},
					},
				},
				orderBy: { startTime: 'desc', id: 'desc' },
				limit: limit + 1,
			})

	const hasMore = rows.length > limit
	const page = hasMore ? rows.slice(0, limit) : rows
	const lastRow = page[page.length - 1]
	const items: PlayHistoryEvent[] = []

	for (const row of page) {
		const track = trackService.formatTrack(row.track)

		if (!track) continue

		items.push({
			id: row.id,
			startTime: row.startTime,
			durationPlayed: row.durationPlayed,
			completed: row.completed,
			track,
		})
	}

	return {
		items,
		nextCursor:
			hasMore && lastRow
				? { startTime: lastRow.startTime, id: lastRow.id }
				: undefined,
	}
}

/**
 * 逐笔播放历史，按播放开始时间严格倒序（同一毫秒用 id 兜底），
 * 与「按歌曲聚合」的统计页面不同，这里不会合并任何记录。
 */
export const usePlayHistoryTimeline = (limit = 30) => {
	const queryKey = playHistoryKeys.timeline(limit)

	return useTracedInfiniteQuery<
		PlayHistoryPage,
		Error,
		InfiniteData<PlayHistoryPage>,
		typeof queryKey,
		PlayHistoryCursor | undefined
	>({
		span: { name: 'play_history.timeline' },
		queryKey,
		queryFn: ({ pageParam }) => fetchPlayHistoryPage(limit, pageParam),
		initialPageParam: undefined,
		getNextPageParam: (lastPage) => lastPage.nextCursor,
		networkMode: 'always',
		staleTime: 0,
		// 与「全部统计」一致：每次进入页面重新拉取，避免缓存住整份历史。
		gcTime: 0,
	})
}

export const useMostPlayedTracks = (days: number, limit: number) => {
	return useTracedQuery({
		span: { name: 'play_history.most_played' },
		queryKey: playHistoryKeys.topPlayed(days, limit),
		queryFn: async ({ span }) => {
			const result = await trackService
				.withTrace(span)
				.getMostPlayedTracksInLastDays({
					days,
					limit,
				})

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		enabled: true,
		networkMode: 'always',
		staleTime: 60 * 1000,
	})
}
