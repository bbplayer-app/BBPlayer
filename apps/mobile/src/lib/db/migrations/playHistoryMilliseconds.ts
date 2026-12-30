import { expoDb } from '@/lib/db/db'
import log from '@/utils/log'

import { dataMigrations } from './state'

const logger = log.extend('migratePlayHistoryToMs')

const migration = dataMigrations.playHistoryMilliseconds

/** 将秒级 play_history.start_time 统一为毫秒级。 */
export function migratePlayHistoryToMs(): void {
	if (migration.isApplied()) return

	try {
		expoDb.withTransactionSync(() => {
			expoDb.runSync(
				`UPDATE play_history SET start_time = CAST(start_time * 1000 AS INTEGER) WHERE start_time < 10000000000`,
			)
			migration.markAsApplied()
		})
		logger.info('database.play_history_units.migrated')
	} catch (error) {
		logger.error('database.play_history_units.failed', {}, error)
	}
}
