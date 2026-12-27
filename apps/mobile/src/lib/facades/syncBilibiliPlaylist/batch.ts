import type { Result } from 'neverthrow'

import type { Playlist } from '@/types/core/media'

import type { PlaylistSyncProgress } from './types'

/** 相邻两个歌单之间的间隔 (ms)，和匹配外部歌单时的防封号延迟一致 */
export const BATCH_SYNC_INTERVAL_MS = 1200

/**
 * 连续这么多个歌单都连不上网络时停下。
 * 只有一个连不上时不停：切换网络时会断一下，后面的多半还能同步
 */
const UNREACHABLE_LIMIT = 2

/** 来自 B 站、可以重新拉取内容的本地歌单 */
export interface BatchSyncTarget {
	id: number
	title: string
	type: Exclude<Playlist['type'], 'local' | 'dynamic'>
	remoteSyncId: number
}

export interface BatchSyncProgress {
	target: BatchSyncTarget
	/** 当前是第几个，从 0 开始 */
	index: number
	total: number
	/** 当前歌单自己的进度，还没有时为 null */
	detail: PlaylistSyncProgress | null
}

export type BatchSyncStopReason = 'cancelled' | 'offline' | 'rate_limited'

export interface BatchSyncReport {
	succeeded: BatchSyncTarget[]
	failed: { target: BatchSyncTarget; error: Error }[]
	/** 提前停下时还没轮到的歌单，它们保持原样 */
	skipped: BatchSyncTarget[]
	/** null 表示每个歌单都轮到了 */
	stopReason: BatchSyncStopReason | null
}

interface BatchSyncOptions {
	targets: readonly BatchSyncTarget[]
	signal: AbortSignal
	sync: (
		target: BatchSyncTarget,
		index: number,
	) => Promise<Result<number | undefined, Error>>
	isOffline: () => Promise<boolean>
	isRateLimited: (error: Error) => boolean
	isUnreachable: (error: Error) => boolean
	wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * 从本地歌单里挑出来自 B 站的，按同步的先后顺序返回。
 *
 * 同步会刷新歌单的 updatedAt，而歌单列表按它倒序排列，
 * 所以从列表最下面的开始同步，完成后它们之间的先后顺序才不会颠倒。
 */
export function selectBatchSyncTargets(
	playlists: readonly Pick<
		Playlist,
		'id' | 'title' | 'type' | 'remoteSyncId'
	>[],
): BatchSyncTarget[] {
	const targets: BatchSyncTarget[] = []

	for (const { id, title, type, remoteSyncId } of playlists) {
		if (type === 'local' || type === 'dynamic' || remoteSyncId === null) {
			continue
		}

		targets.push({ id, title, type, remoteSyncId })
	}

	return targets.toReversed()
}

/** 等待一段时间，signal 中止时立即返回 */
export function waitUnlessAborted(
	ms: number,
	signal: AbortSignal,
): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve()

			return
		}

		const finish = () => {
			clearTimeout(timer)
			signal.removeEventListener('abort', finish)
			resolve()
		}

		const timer = setTimeout(finish, ms)
		signal.addEventListener('abort', finish)
	})
}

async function getSyncError(
	run: () => Promise<Result<number | undefined, Error>>,
): Promise<Error | null> {
	try {
		const result = await run()

		return result.isErr() ? result.error : null
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error))
	}
}

/**
 * 依次同步多个歌单，一次只同步一个，歌单之间留出间隔。
 *
 * - 单个歌单失败不影响后面的
 * - 取消、断网或触发风控时停下，没轮到的歌单放进 skipped
 * - 系统显示有网但其实连不上时（比如 Wi-Fi 没有外网），连续两个歌单失败后按断网处理
 * - 单个歌单的同步不能中途取消，所以 signal 只在两个歌单之间生效
 */
export async function runBatchSync({
	targets,
	signal,
	sync,
	isOffline,
	isRateLimited,
	isUnreachable,
	wait = waitUnlessAborted,
}: BatchSyncOptions): Promise<BatchSyncReport> {
	const succeeded: BatchSyncReport['succeeded'] = []
	const failed: BatchSyncReport['failed'] = []
	let unreachableInRow = 0

	const stopBefore = (
		index: number,
		stopReason: BatchSyncStopReason,
	): BatchSyncReport => ({
		succeeded,
		failed,
		skipped: targets.slice(index),
		stopReason,
	})

	for (const [index, target] of targets.entries()) {
		if (index > 0) await wait(BATCH_SYNC_INTERVAL_MS, signal)

		let offline: boolean

		try {
			offline = await isOffline()
		} catch {
			// 网络状态查询失败时保留已有结果，暂停后续同步。
			offline = true
		}

		if (signal.aborted) return stopBefore(index, 'cancelled')

		if (offline) return stopBefore(index, 'offline')

		const error = await getSyncError(() => sync(target, index))

		if (!error) {
			succeeded.push(target)
			unreachableInRow = 0
			continue
		}

		failed.push({ target, error })
		unreachableInRow = isUnreachable(error) ? unreachableInRow + 1 : 0

		const hasNext = index + 1 < targets.length

		if (hasNext && isRateLimited(error)) {
			return stopBefore(index + 1, 'rate_limited')
		}

		if (hasNext && unreachableInRow >= UNREACHABLE_LIMIT) {
			return stopBefore(index + 1, 'offline')
		}
	}

	return { succeeded, failed, skipped: [], stopReason: null }
}
