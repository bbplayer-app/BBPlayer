import assert from 'node:assert/strict'
import test from 'node:test'

import {
	BATCH_SYNC_INTERVAL_MS,
	runBatchSync,
	selectBatchSyncTargets,
	waitUnlessAborted,
} from '../batch.ts'
import {
	isRateLimitCode,
	isUnreachable,
	selectPageListError,
} from '../failures.ts'

const target = (id) => ({
	id,
	title: `歌单 ${id}`,
	type: 'favorite',
	remoteSyncId: id * 100,
})

const ok = (value) => ({ isErr: () => false, value })
const err = (error) => ({ isErr: () => true, error })
const unreachable = () => err(new Error('unreachable'))

const failure = (type, msgCode, message) => ({
	type,
	data: { msgCode },
	message,
})

const ids = (targets) => targets.map((item) => item.id)

/** 记录同步和等待的先后顺序，outcomes 按歌单 id 指定结果，默认成功 */
function setup({ count = 3, outcomes = {}, onSync, onWait, offlineAt } = {}) {
	const events = []
	const controller = new AbortController()
	let offlineChecks = 0

	const options = {
		targets: Array.from({ length: count }, (_, index) => target(index + 1)),
		signal: controller.signal,
		sync: async ({ id }) => {
			events.push(`sync ${id}`)
			onSync?.(id, controller)

			const outcome = outcomes[id]

			if (outcome === undefined) return ok(id)

			return outcome()
		},
		isOffline: async () => {
			offlineChecks += 1

			return offlineAt !== undefined && offlineChecks >= offlineAt
		},
		isRateLimited: (error) => error.message === 'rate limited',
		isUnreachable: (error) => error.message === 'unreachable',
		wait: async (ms) => {
			events.push(`wait ${ms}`)
			onWait?.(controller)
		},
	}

	return { controller, events, options }
}

test('一次同步一个，只在歌单之间等待', async () => {
	const { events, options } = setup()
	const report = await runBatchSync(options)

	assert.deepEqual(events, [
		'sync 1',
		`wait ${BATCH_SYNC_INTERVAL_MS}`,
		'sync 2',
		`wait ${BATCH_SYNC_INTERVAL_MS}`,
		'sync 3',
	])
	assert.deepEqual(ids(report.succeeded), [1, 2, 3])
	assert.deepEqual(report.failed, [])
	assert.deepEqual(report.skipped, [])
	assert.equal(report.stopReason, null)
})

test('前一个没同步完，不会开始下一个', async () => {
	const { options } = setup()
	let running = 0
	let maxRunning = 0

	await runBatchSync({
		...options,
		sync: async ({ id }) => {
			running += 1
			maxRunning = Math.max(maxRunning, running)
			await new Promise((resolve) => setTimeout(resolve, 5))
			running -= 1

			return ok(id)
		},
	})

	assert.equal(maxRunning, 1)
})

test('单个歌单失败或抛异常，后面的照常同步', async () => {
	const { options } = setup({
		count: 4,
		outcomes: {
			1: () => err(new Error('收藏夹不存在')),
			2: () => {
				throw new Error('数据库写入失败')
			},
		},
	})

	const report = await runBatchSync(options)

	assert.deepEqual(ids(report.succeeded), [3, 4])
	assert.deepEqual(
		report.failed.map(({ target: item, error }) => [item.id, error.message]),
		[
			[1, '收藏夹不存在'],
			[2, '数据库写入失败'],
		],
	)
	assert.equal(report.stopReason, null)
})

test('同步途中取消：当前歌单同步完再停，不开始下一个', async () => {
	const { events, options } = setup({
		onSync: (id, controller) => {
			if (id === 1) controller.abort()
		},
	})

	const report = await runBatchSync(options)

	assert.deepEqual(
		events.filter((event) => event.startsWith('sync')),
		['sync 1'],
	)
	assert.deepEqual(ids(report.succeeded), [1])
	assert.deepEqual(ids(report.skipped), [2, 3])
	assert.equal(report.stopReason, 'cancelled')
})

test('等待间隔时取消，不开始下一个', async () => {
	const { options } = setup({ onWait: (controller) => controller.abort() })
	const report = await runBatchSync(options)

	assert.deepEqual(ids(report.succeeded), [1])
	assert.deepEqual(ids(report.skipped), [2, 3])
	assert.equal(report.stopReason, 'cancelled')
})

test('检查网络期间取消，不开始下一个', async () => {
	const { controller, events, options } = setup()

	const report = await runBatchSync({
		...options,
		isOffline: async () => {
			controller.abort()

			return false
		},
	})

	assert.deepEqual(events, [])
	assert.deepEqual(ids(report.skipped), [1, 2, 3])
	assert.equal(report.stopReason, 'cancelled')
})

test('最后一个歌单同步途中取消，按正常完成处理', async () => {
	const { options } = setup({
		onSync: (id, controller) => {
			if (id === 3) controller.abort()
		},
	})

	const report = await runBatchSync(options)

	assert.deepEqual(ids(report.succeeded), [1, 2, 3])
	assert.equal(report.stopReason, null)
})

test('触发风控后停下，剩下的不算失败', async () => {
	const { events, options } = setup({
		count: 4,
		outcomes: { 2: () => err(new Error('rate limited')) },
	})

	const report = await runBatchSync(options)

	assert.equal(events.at(-1), 'sync 2')
	assert.deepEqual(ids(report.succeeded), [1])
	assert.deepEqual(
		report.failed.map(({ target: item }) => item.id),
		[2],
	)
	assert.deepEqual(ids(report.skipped), [3, 4])
	assert.equal(report.stopReason, 'rate_limited')
})

test('最后一个歌单触发风控，没有剩下的，只算这一个失败', async () => {
	const { options } = setup({
		outcomes: { 3: () => err(new Error('rate limited')) },
	})

	const report = await runBatchSync(options)

	assert.equal(report.failed.length, 1)
	assert.deepEqual(report.skipped, [])
	assert.equal(report.stopReason, null)
})

test('一开始就断网，一个都不同步', async () => {
	const { events, options } = setup({ offlineAt: 1 })
	const report = await runBatchSync(options)

	assert.deepEqual(events, [])
	assert.deepEqual(ids(report.skipped), [1, 2, 3])
	assert.equal(report.stopReason, 'offline')
})

test('中途断网，停在还没开始的歌单前', async () => {
	const { options } = setup({ offlineAt: 3 })
	const report = await runBatchSync(options)

	assert.deepEqual(ids(report.succeeded), [1, 2])
	assert.deepEqual(ids(report.skipped), [3])
	assert.equal(report.stopReason, 'offline')
})

test('网络状态查询失败时保留成功和失败记录，跳过剩余歌单', async () => {
	const error = new Error('收藏夹不存在')
	const { options } = setup({ count: 4, outcomes: { 2: () => err(error) } })
	let checks = 0

	const report = await runBatchSync({
		...options,
		isOffline: async () => {
			if (++checks === 3) throw new Error('NetInfo 查询失败')

			return false
		},
	})

	assert.deepEqual(ids(report.succeeded), [1])
	assert.deepEqual(report.failed, [{ target: target(2), error }])
	assert.deepEqual(ids(report.skipped), [3, 4])
	assert.equal(report.stopReason, 'offline')
})

test('并发查询分 P 时，限流和网络错误按任意顺序返回都保留限流错误', () => {
	const limited = failure('ResponseFailed', -412, '限流')
	const network = failure('RequestFailed', 0, '网络连接失败')

	assert.equal(selectPageListError(null, network), network)
	assert.equal(selectPageListError(limited, network), limited)
	assert.equal(selectPageListError(network, limited), limited)
})

test('连续两个歌单连不上网络，停下，剩下的不算失败', async () => {
	const { events, options } = setup({
		count: 5,
		outcomes: { 2: unreachable, 3: unreachable },
	})

	const report = await runBatchSync(options)

	assert.equal(events.at(-1), 'sync 3')
	assert.deepEqual(ids(report.succeeded), [1])
	assert.deepEqual(
		report.failed.map(({ target: item }) => item.id),
		[2, 3],
	)
	assert.deepEqual(ids(report.skipped), [4, 5])
	assert.equal(report.stopReason, 'offline')
})

test('连不上网络的歌单不连续，照常同步完', async () => {
	const { options } = setup({
		count: 6,
		outcomes: {
			1: unreachable,
			// 中间成功过，重新计数
			3: unreachable,
			// 中间是别的错误，说明能连上，也重新计数
			4: () => err(new Error('收藏夹不存在')),
			5: unreachable,
		},
	})

	const report = await runBatchSync(options)

	assert.deepEqual(ids(report.succeeded), [2, 6])
	assert.deepEqual(
		report.failed.map(({ target: item }) => item.id),
		[1, 3, 4, 5],
	)
	assert.equal(report.stopReason, null)
})

test('最后两个歌单连不上网络，没有剩下的，只算这两个失败', async () => {
	const { options } = setup({ outcomes: { 2: unreachable, 3: unreachable } })
	const report = await runBatchSync(options)

	assert.equal(report.failed.length, 2)
	assert.deepEqual(report.skipped, [])
	assert.equal(report.stopReason, null)
})

test('没有歌单时直接完成', async () => {
	const { events, options } = setup({ count: 0 })
	const report = await runBatchSync(options)

	assert.deepEqual(events, [])
	assert.equal(report.stopReason, null)
})

test('只挑来自 B 站的歌单，并从列表最下面的开始', () => {
	const playlists = [
		{ id: 1, title: '收藏夹', type: 'favorite', remoteSyncId: 11 },
		{ id: 2, title: '本地歌单', type: 'local', remoteSyncId: 22 },
		{ id: 3, title: '合集', type: 'collection', remoteSyncId: 33 },
		{ id: 4, title: '动态歌单', type: 'dynamic', remoteSyncId: 44 },
		{ id: 5, title: '系列', type: 'series', remoteSyncId: 55 },
		{ id: 6, title: '分 P 视频', type: 'multi_page', remoteSyncId: 66 },
		{ id: 7, title: '没有来源的收藏夹', type: 'favorite', remoteSyncId: null },
	]

	assert.deepEqual(ids(selectBatchSyncTargets(playlists)), [6, 5, 3, 1])
	assert.deepEqual(ids(playlists), [1, 2, 3, 4, 5, 6, 7])
})

test('风控和限流的状态码会停下，普通错误不会', () => {
	for (const code of [412, 429, -352, -412, -509, -799]) {
		assert.equal(isRateLimitCode(code), true, String(code))
	}

	for (const code of [0, 404, 500, -101, -403, -404]) {
		assert.equal(isRateLimitCode(code), false, String(code))
	}
})

test('没收到响应才算连不上网络，不看错误文字', () => {
	const messages = [
		'请求失败: Exception in CronetUrlRequest: net::ERR_NAME_NOT_RESOLVED',
		'请求失败: Error Domain=NSURLErrorDomain Code=-1009 "The Internet connection appears to be offline."',
	]

	for (const message of messages) {
		assert.equal(isUnreachable(failure('RequestFailed', 0, message)), true)
	}

	const others = [
		failure('RequestFailed', 502, '请求 bilibili API 失败: 502'),
		failure('ResponseFailed', -404, '啥都木有'),
		failure('ResponseFailed', 0, 'JSON Parse error'),
		failure('RequestAborted', 0, '请求被取消'),
		failure(undefined, 0, '未知错误'),
	]

	for (const item of others) {
		assert.equal(isUnreachable(item), false, item.message)
	}
})

test('等待可以被取消打断，平时等满时间', async () => {
	const controller = new AbortController()
	const startedAt = performance.now()
	const waiting = waitUnlessAborted(60_000, controller.signal)
	controller.abort()
	await waiting
	await waitUnlessAborted(60_000, controller.signal)
	assert.ok(performance.now() - startedAt < 1000)

	const fullWaitStartedAt = performance.now()
	await waitUnlessAborted(30, new AbortController().signal)
	assert.ok(performance.now() - fullWaitStartedAt >= 25)
})
