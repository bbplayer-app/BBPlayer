import {
	DownloadState,
	type DownloadTask,
	Orpheus,
	type Track as OrpheusTrack,
} from '@bbplayer/orpheus'

import {
	tracedQueryOptions,
	useTracedQueries,
	useTracedQuery,
} from '@/hooks/utils/useTracedQuery'
import { queryClient } from '@/lib/config/queryClient'

export const orpheusQueryKeys = {
	all: ['orpheus'] as const,
	batchDownloadStatus: (ids: string[]) =>
		[...orpheusQueryKeys.all, 'batchDownloadStatus', ids] as const,
	shuffleMode: () => [...orpheusQueryKeys.all, 'shuffleMode'] as const,
	downloadTasks: () => [...orpheusQueryKeys.all, 'downloadTasks'] as const,
	playerQueue: () => [...orpheusQueryKeys.all, 'playerQueue'] as const,
	sleepTimer: () => [...orpheusQueryKeys.all, 'sleepTimerEndAt'] as const,
	completedDownloads: () =>
		[...orpheusQueryKeys.all, 'completedDownloads'] as const,
	playbackCacheStats: () =>
		[...orpheusQueryKeys.all, 'playbackCacheStats'] as const,
}

queryClient.setQueryDefaults(orpheusQueryKeys.all, {
	// 本地数据库查询和网络无关，网络恢复时重查只会在后台把 JS 线程堵住
	refetchOnReconnect: false,
	networkMode: 'always',
	gcTime: 0,
	staleTime: 0,
	retry: false,
})

// Android 删除是异步的。按原曲 ID 更新所有已挂载列表，避免删除后仍显示已缓存。
Orpheus.addListener('onDownloadUpdated', ({ id, state }) => {
	if (
		state !== DownloadState.COMPLETED &&
		state !== DownloadState.REMOVING &&
		state !== DownloadState.FAILED
	)
		return

	queryClient.setQueriesData<Record<string, DownloadState>>(
		{
			queryKey: [...orpheusQueryKeys.all, 'batchDownloadStatus'],
			predicate: ({ queryKey }) =>
				Array.isArray(queryKey[2]) && queryKey[2].includes(id),
		},
		(previous) => previous && { ...previous, [id]: state },
	)

	if (state === DownloadState.COMPLETED) {
		void queryClient.invalidateQueries({
			queryKey: orpheusQueryKeys.completedDownloads(),
		})
	} else if (state === DownloadState.REMOVING) {
		queryClient.setQueryData<DownloadTask[]>(
			orpheusQueryKeys.completedDownloads(),
			(tasks) => tasks?.filter((task) => task.id !== id),
		)
	}
})

export function useBatchDownloadStatus(ids: string[]) {
	return useTracedQuery({
		span: { name: 'download.batch_status' },
		queryKey: orpheusQueryKeys.batchDownloadStatus(ids),
		queryFn: async () => {
			return await Orpheus.getDownloadStatusByIds(ids)
		},
		staleTime: 0,
		gcTime: 0,
		enabled: ids.length > 0,
	})
}

// 原生侧 id 数不超过 200 时逐个按主键查，块大小要小于这个值，避免每块都扫一遍下载表
const DOWNLOAD_STATUS_CHUNK_SIZE = 100

function mergeDownloadStatusChunks(
	results: { data?: Record<string, DownloadState> }[],
): Record<string, DownloadState> | undefined {
	if (results.every((result) => result.data === undefined)) return undefined

	return Object.assign({}, ...results.map((result) => result.data))
}

function getCachedDownloadStatus(
	ids: string[],
): Record<string, DownloadState> | undefined {
	const cached = queryClient.getQueriesData<Record<string, DownloadState>>({
		queryKey: [...orpheusQueryKeys.all, 'batchDownloadStatus'],
	})

	if (cached.length === 0) return undefined

	const wanted = new Set(ids)
	const result: Record<string, DownloadState> = {}

	for (const [, data] of cached) {
		if (!data) continue

		for (const [id, state] of Object.entries(data)) {
			if (wanted.has(id)) result[id] = state
		}
	}

	return result
}

/**
 * 查询一个可能很长、会不断追加的列表（如分页加载的歌单）的下载状态。
 *
 * 按固定下标切成每块 {@link DOWNLOAD_STATUS_CHUNK_SIZE} 个分别查询并缓存。列表追加一页时，
 * 前面已满的块 queryKey 不变，只有最后一块会重查，而不是把已加载的全部 id 重新查一遍。
 */
export function useChunkedDownloadStatus(ids: string[]) {
	const chunks: string[][] = []

	for (let i = 0; i < ids.length; i += DOWNLOAD_STATUS_CHUNK_SIZE) {
		chunks.push(ids.slice(i, i + DOWNLOAD_STATUS_CHUNK_SIZE))
	}

	return useTracedQueries({
		queries: chunks.map((chunk) =>
			tracedQueryOptions({
				span: {
					name: 'download.batch_status',
					attributes: { 'bbplayer.download.id_count': chunk.length },
				},
				queryKey: orpheusQueryKeys.batchDownloadStatus(chunk),
				queryFn: async () => await Orpheus.getDownloadStatusByIds(chunk),
				// 最后一块追加 id 后 queryKey 会变，新查询返回前先用旧块里已有的状态顶上，
				// 避免已下载的曲目短暂显示成未下载
				placeholderData: () => getCachedDownloadStatus(chunk),
				staleTime: 0,
				gcTime: 0,
			}),
		),
		combine: mergeDownloadStatusChunks,
	})
}

export function useShuffleMode() {
	return useTracedQuery({
		span: { name: 'player.shuffle_mode' },
		queryKey: orpheusQueryKeys.shuffleMode(),
		queryFn: () => Orpheus.getShuffleMode(),
		gcTime: 0,
		staleTime: 0,
	})
}

export function useDownloadTasks() {
	return useTracedQuery({
		span: { name: 'download.tasks' },
		queryKey: orpheusQueryKeys.downloadTasks(),
		queryFn: async () => {
			return await Orpheus.getUncompletedDownloadTasks()
		},
		staleTime: 0,
	})
}

export function useCompletedDownloads() {
	return useTracedQuery({
		span: { name: 'download.completed' },
		queryKey: orpheusQueryKeys.completedDownloads(),
		queryFn: async () => {
			return await Orpheus.getCompletedDownloadTasks()
		},
		staleTime: 0,
	})
}

/**
 * Media3 在线播放 LRU 缓存统计（仅 Android）。
 *
 * `refetchIntervalMs` 用于调试页观察短时间窗口；不传则只在进入时读一次。
 */
export function usePlaybackCacheStats(
	enabled = true,
	refetchIntervalMs?: number,
) {
	return useTracedQuery({
		span: { name: 'player.cache_stats' },
		queryKey: orpheusQueryKeys.playbackCacheStats(),
		queryFn: () => Orpheus.getPlaybackCacheStats(),
		staleTime: 0,
		gcTime: 0,
		enabled,
		refetchInterval: refetchIntervalMs,
		refetchIntervalInBackground: false,
		meta: { silent: true },
	})
}

/**
 * 播放队列。大队列时读一次开销不小，调用方应只在真正展示队列时启用。
 */
export function usePlayerQueue(enabled: boolean = true) {
	return useTracedQuery<OrpheusTrack[]>({
		span: { name: 'player.queue' },
		queryKey: orpheusQueryKeys.playerQueue(),
		queryFn: () => Orpheus.getQueue(),
		staleTime: 0,
		enabled,
		gcTime: 0,
	})
}

let playerQueueListening = false
let invalidateTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 队列变化时让播放队列查询失效：没有启用中的查询时只标记过期，不读取原生队列。
 *
 * 一次队列操作会连续触发多个 onQueueChanged，而原生调用无法真正取消，
 * 所以先防抖合并，避免排起一串重复读取。
 */
export function listenPlayerQueueChanges() {
	if (playerQueueListening) return
	playerQueueListening = true

	Orpheus.addListener('onQueueChanged', () => {
		if (invalidateTimer) clearTimeout(invalidateTimer)
		invalidateTimer = setTimeout(() => {
			invalidateTimer = null
			void queryClient.invalidateQueries({
				queryKey: orpheusQueryKeys.playerQueue(),
			})
		}, 100)
	})
}

export function useSleepTimer() {
	return useTracedQuery({
		span: { name: 'player.sleep_timer' },
		queryFn: async () => {
			if (Orpheus.getSleepTimerState) return Orpheus.getSleepTimerState()
			const endAt = await Orpheus.getSleepTimerEndTime()

			return endAt ? { endAt, finishTrack: false, waiting: false } : null
		},
		queryKey: orpheusQueryKeys.sleepTimer(),
		refetchInterval: ({ state }) => {
			const timer = state.data

			if (!timer) return false

			return timer.waiting ? 1000 : Math.max(250, timer.endAt - Date.now())
		},
		gcTime: 0,
		staleTime: 0,
	})
}
