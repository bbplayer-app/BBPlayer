import { drizzle } from 'drizzle-orm/expo-sqlite/async'
import * as SQLite from 'expo-sqlite'

import { getActiveUiSpan, traceSpan } from '@/lib/tracing'
import log from '@/utils/log'

import { relations } from './schema'

const logger = log.extend('DB')

const DATABASE_NAME = 'db.db'

/** 写锁被占用时最多等待的时间。超过它说明设备太慢，或者某个事务开得太久 */
const BUSY_TIMEOUT_MS = 5000

/** 事务开着超过这个时间就记一条日志，便于找出过重的事务 */
const SLOW_TRANSACTION_MS = 1000

export const expoDb = SQLite.openDatabaseSync(DATABASE_NAME, {
	enableChangeListener: true,
})

// SQLite 默认不强制外键约束，必须每次连接时手动开启
expoDb.execSync('PRAGMA foreign_keys = ON;')

// WAL 让读写互不阻塞；该设置写入文件头，之后的连接都会沿用
expoDb.execSync('PRAGMA journal_mode = WAL;')

// 事务在独立连接上执行，主连接写入时可能要等事务释放写锁
expoDb.execSync(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`)

function createDatabase(connection: SQLite.SQLiteDatabase) {
	return drizzle(connection, { relations })
}

const db = createDatabase(expoDb)

export type AppDatabase = typeof db

export type AppTransaction = Parameters<
	Parameters<AppDatabase['transaction']>[0]
>[0]

/** service 的 `withDB` 既能接主实例，也能接事务里的 `tx` */
export type DatabaseConnection = AppDatabase | AppTransaction

type TransactionCommitListener = () => void

const transactionCommitListeners = new Set<TransactionCommitListener>()

/**
 * 订阅独立连接上的事务提交。
 *
 * expo-sqlite 的表变更事件在语句执行时就会发出，这时事务还没提交，
 * 收到事件立刻在主连接上重查只能读到旧数据。需要实时数据的地方要在提交后再查一次。
 */
export function addTransactionCommitListener(
	listener: TransactionCommitListener,
): () => void {
	transactionCommitListeners.add(listener)

	return () => {
		transactionCommitListeners.delete(listener)
	}
}

function notifyTransactionCommitted() {
	for (const listener of transactionCommitListeners) {
		try {
			listener()
		} catch (error) {
			logger.error('db.transaction.commit_listener_failed', undefined, error)
		}
	}
}

async function openTransactionConnection(): Promise<SQLite.SQLiteDatabase> {
	const connection = await SQLite.openDatabaseAsync(DATABASE_NAME, {
		enableChangeListener: true,
		useNewConnection: true,
	})

	try {
		await connection.execAsync(
			`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`,
		)
	} catch (error) {
		await connection.closeAsync()
		throw error
	}

	return connection
}

/**
 * 在一条独立连接上用 `BEGIN IMMEDIATE` 执行事务。
 *
 * drizzle 自带的事务是在共享连接上执行 `BEGIN`，事务等待期间别处发到同一连接的查询会混进事务。
 * 换成独立连接后：
 * - 别的连接的写入要等事务提交（最多 `BUSY_TIMEOUT_MS`），读取看不到未提交的数据
 * - 回调抛错或返回的 promise reject 时整个事务回滚
 * - 回调里只能通过 `tx` 读写；通过主实例写入会一直等到事务结束，最终超时失败
 */
async function runExclusiveTransaction<T>(
	fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
	const startedAt = performance.now()
	const connection = await openTransactionConnection()

	try {
		const txDb = createDatabase(connection)
		let lockedAt = startedAt

		try {
			const result = await txDb.transaction(
				(tx) => {
					lockedAt = performance.now()

					return fn(tx)
				},
				{ behavior: 'immediate' },
			)

			notifyTransactionCommitted()

			return result
		} finally {
			const durationMs = Math.round(performance.now() - lockedAt)

			if (durationMs >= SLOW_TRANSACTION_MS) {
				logger.warning('db.transaction.slow', {
					'db.transaction.duration_ms': durationMs,
					'db.transaction.lock_wait_ms': Math.round(lockedAt - startedAt),
				})
			}
		}
	} finally {
		await connection.closeAsync()
	}
}

db.transaction = (fn) =>
	traceSpan(
		getActiveUiSpan(),
		{
			name: 'db.transaction',
			op: 'db.transaction',
			attributes: { 'db.system.name': 'sqlite' },
		},
		() => runExclusiveTransaction(fn),
	)

export default db
