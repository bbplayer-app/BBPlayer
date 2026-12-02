import { getTableName } from 'drizzle-orm'
import type { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { addDatabaseChangeListener } from 'expo-sqlite'
import { useEffect, useState } from 'react'

import { toError } from '@/components/error-boundary/toError'

import { addTransactionCommitListener } from './db'

interface LiveQueryResult<TRow> {
	/** 首次查询返回前是空数组 */
	data: TRow[]
	error: Error | undefined
}

/**
 * 查询结果随 `table` 的变化自动刷新。
 *
 * 和 drizzle 自带的版本相比：
 * - 事务在独立连接上执行，表变更事件发出时事务还没提交，所以事务提交后会再查一次
 * - 只采用最后一次查询的结果，避免先发后到的旧结果覆盖新结果
 * - 监听的表由调用方显式给出，查询里 join 了别的表时也能选对
 *
 * `query` 每次渲染都会重建，只有 `deps` 变化时才换用新的查询重新订阅。
 */
export function useLiveQuery<TRow>(
	table: SQLiteTable,
	query: PromiseLike<TRow[]>,
	deps: readonly unknown[] = [],
): LiveQueryResult<TRow> {
	const [result, setResult] = useState<LiveQueryResult<TRow>>({
		data: [],
		error: undefined,
	})

	useEffect(() => {
		const tableName = getTableName(table)
		let latestRun = 0
		let disposed = false

		const run = () => {
			const runId = ++latestRun

			Promise.resolve(query)
				.then((data) => {
					if (disposed || runId !== latestRun) return
					setResult({ data, error: undefined })
				})
				.catch((error) => {
					if (disposed || runId !== latestRun) return
					setResult((previous) => ({
						data: previous.data,
						error: toError(error),
					}))
				})
		}

		run()

		const changeSubscription = addDatabaseChangeListener((event) => {
			if (event.tableName === tableName) run()
		})

		const removeCommitListener = addTransactionCommitListener(run)

		return () => {
			disposed = true
			changeSubscription.remove()
			removeCommitListener()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 查询每次渲染都会重建，由调用方用 deps 决定何时重新订阅
	}, [table, ...deps])

	return result
}
