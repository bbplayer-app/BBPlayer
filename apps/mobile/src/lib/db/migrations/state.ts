import { expoDb } from '@/lib/db/db'
import { storage } from '@/utils/mmkv'

const DATA_MIGRATIONS_TABLE = '__bbplayer_data_migrations'

export const legacyMigrationKeys = [
	'db_schema_version',
	'sort_key_migrated_v1',
	'sort_key_migrated_v2', // gitleaks:allow
	'sort_key_migrated_v3',
	'play_history_migrated_v1',
	'independent_account_migrated_v1',
	'play_history_ms_migrated_v1',
] as const

type LegacyDataMigrationKey = Exclude<
	(typeof legacyMigrationKeys)[number],
	'db_schema_version' | 'sort_key_migrated_v1'
>

/** A JS data migration and its one-time legacy MMKV marker. */
class DataMigration {
	public constructor(
		readonly name: string,
		private readonly legacyStorageKey: LegacyDataMigrationKey,
	) {}

	public isApplied(): boolean {
		expoDb.execSync(
			`CREATE TABLE IF NOT EXISTS ${DATA_MIGRATIONS_TABLE} (name TEXT PRIMARY KEY NOT NULL)`,
		)

		const applied = expoDb.getFirstSync<{ name: string }>(
			`SELECT name FROM ${DATA_MIGRATIONS_TABLE} WHERE name = ?`,
			[this.name],
		)

		if (applied) {
			storage.remove(this.legacyStorageKey)

			return true
		}

		const appliedInLegacyStorage =
			storage.getBoolean(this.legacyStorageKey) === true

		if (appliedInLegacyStorage) {
			this.markAsApplied()
		}

		storage.remove(this.legacyStorageKey)

		return appliedInLegacyStorage
	}

	public markAsApplied(): void {
		expoDb.runSync(
			`INSERT OR IGNORE INTO ${DATA_MIGRATIONS_TABLE} (name) VALUES (?)`,
			[this.name],
		)
	}
}

export const dataMigrations = {
	sortKeysV2: new DataMigration('sort_key_v2', 'sort_key_migrated_v2'), // gitleaks:allow
	sortKeysV3: new DataMigration('sort_key_v3', 'sort_key_migrated_v3'), // gitleaks:allow
	playHistory: new DataMigration('play_history_v1', 'play_history_migrated_v1'),
	independentAccount: new DataMigration(
		'independent_account_v1',
		'independent_account_migrated_v1',
	),
	playHistoryMilliseconds: new DataMigration(
		'play_history_ms_v1',
		'play_history_ms_migrated_v1',
	),
}

const dataNames = Object.values(dataMigrations).map(
	(migration) => migration.name,
)

/** 按 Drizzle 的迁移名和本地数据迁移名核对，旧库缺表或缺列时交给完整迁移处理。 */
export function areMigrationsApplied(
	migrations: Record<string, string>,
): boolean {
	const sqlNames = Object.keys(migrations)

	if (!sqlNames.length) return false

	try {
		const row = expoDb.getFirstSync<{ sqlCount: number; dataCount: number }>(
			`SELECT
				(SELECT COUNT(DISTINCT name) FROM __drizzle_migrations
				 WHERE name IN (${sqlNames.map(() => '?').join(',')})) AS sqlCount,
				(SELECT COUNT(*) FROM ${DATA_MIGRATIONS_TABLE}
				 WHERE name IN (${dataNames.map(() => '?').join(',')})) AS dataCount`,
			[...sqlNames, ...dataNames],
		)

		return (
			row?.sqlCount === sqlNames.length && row.dataCount === dataNames.length
		)
	} catch {
		return false
	}
}

/** The SQL migration journal replaces these two obsolete MMKV-only markers. */
export function clearObsoleteLegacyMigrationKeys(): void {
	storage.remove('db_schema_version')
	storage.remove('sort_key_migrated_v1')
}

/** Never let a destination device's legacy flags affect a restored database. */
export function clearLegacyMigrationKeys(): void {
	for (const key of legacyMigrationKeys) {
		storage.remove(key)
	}
}
