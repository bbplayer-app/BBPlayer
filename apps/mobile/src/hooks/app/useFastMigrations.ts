import { migrate } from 'drizzle-orm/expo-sqlite/async/migrator'
import { useEffect, useReducer } from 'react'

import type { AppDatabase } from '@/lib/db/db'
import {
	areMigrationsApplied,
	clearObsoleteLegacyMigrationKeys,
	migrateIndependentAccountReset,
	migratePlayHistory,
	migratePlayHistoryToMs,
	migrateSortKeysV2,
	migrateSortKeysV3,
} from '@/lib/db/migrations'
import { endStartupPhase, startStartupPhase } from '@/lib/startupTrace'
import log from '@/utils/log'

const logger = log.extend('useFastMigrations')

interface MigrationConfig {
	migrations: Record<string, string>
}

interface State {
	success: boolean
	error?: Error
}

type Action =
	| { type: 'migrating' }
	| { type: 'migrated'; payload: true }
	| { type: 'error'; payload: Error }

export const useFastMigrations = (
	db: AppDatabase,
	migrations: MigrationConfig,
): State => {
	const initialState: State = {
		success: false,
		error: undefined,
	}

	const fetchReducer = (state: State, action: Action): State => {
		switch (action.type) {
			case 'migrating': {
				return { ...initialState }
			}

			case 'migrated': {
				return { ...initialState, success: action.payload }
			}

			case 'error': {
				return { ...initialState, error: action.payload }
			}

			default: {
				return state
			}
		}
	}

	const [state, dispatch] = useReducer(fetchReducer, initialState)

	useEffect(() => {
		const runMigration = async () => {
			dispatch({ type: 'migrating' })
			startStartupPhase('app.startup.db_migrate')

			try {
				if (!areMigrationsApplied(migrations.migrations)) {
					await migrate(db, migrations)
					clearObsoleteLegacyMigrationKeys()
					migrateSortKeysV2()
					migrateSortKeysV3()
					migratePlayHistory()
					migrateIndependentAccountReset()
					migratePlayHistoryToMs()
				}

				endStartupPhase('app.startup.db_migrate')
				dispatch({ type: 'migrated', payload: true })
			} catch (error) {
				// 失败也记下迁移花了多久
				endStartupPhase('app.startup.db_migrate')
				logger.error('database.migration.failed', {}, error)
				dispatch({ type: 'error', payload: error as Error })
			}
		}

		void runMigration()
	}, [db, migrations])

	return state
}
