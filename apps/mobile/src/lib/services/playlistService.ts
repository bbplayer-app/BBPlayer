import type { SQL } from 'drizzle-orm'
import {
	and,
	desc,
	EmptyFilter,
	eq,
	inArray,
	like,
	lt,
	or,
	sql,
} from 'drizzle-orm'
import { generateKeyBetween } from 'fractional-indexing'
import { ResultAsync, errAsync, okAsync } from 'neverthrow'

import type { PlaylistSort } from '@/features/playlist/local/sort'
import defaultDb, { type DatabaseConnection } from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { ServiceError } from '@/lib/errors'
import {
	DatabaseError,
	createPlaylistNotFound,
	createTrackNotInPlaylist,
	createValidationError,
} from '@/lib/errors/service'
import { dbSpan, type TraceParent, traceSpan } from '@/lib/tracing'
import type { Playlist, Track } from '@/types/core/media'
import type {
	CreatePlaylistPayload,
	ReorderLocalPlaylistTrackPayload,
	UpdatePlaylistPayload,
} from '@/types/services/playlist'

import type { TrackService } from './trackService'
import { trackService as trackServiceInstance } from './trackService'

type PlaylistTrackRow = typeof schema.playlistTracks.$inferSelect & {
	track: typeof schema.tracks.$inferSelect & {
		artist: typeof schema.artists.$inferSelect | null
		bilibiliMetadata: typeof schema.bilibiliMetadata.$inferSelect | null
		localMetadata: typeof schema.localMetadata.$inferSelect | null
	}
}

type DynamicPlaylistTrackSqlRow = {
	sourcePosition: number
	trackId: number
	sourceSortKey: string
	sortKey: string
	createdAt: number
	trackUniqueKey: string
	trackTitle: string
	trackArtistId: number | null
	trackCoverUrl: string | null
	trackDuration: number
	trackPlaybackRange: string | null
	trackCreatedAt: number
	trackSource: 'bilibili' | 'local'
	trackUpdatedAt: number
	artistId: number | null
	artistName: string | null
	artistAvatarUrl: string | null
	artistSignature: string | null
	artistSource: 'bilibili' | 'local' | null
	artistRemoteId: string | null
	artistCreatedAt: number | null
	artistUpdatedAt: number | null
	bilibiliTrackId: number | null
	bilibiliBvid: string | null
	bilibiliCid: number | null
	bilibiliIsMultiPage: number | boolean | null
	bilibiliMainTrackTitle: string | null
	bilibiliVideoIsValid: number | boolean | null
	localTrackId: number | null
	localPath: string | null
}

type DynamicPlaylistStats = {
	itemCount: number
	validTrackCount: number
	totalDuration: number
}

type SortedCursor = {
	orderedIds: number[]
	offset: number
}

export type PlaylistTracksCursor =
	| SortedCursor
	| {
			lastSortKey: string
			createdAt: number
			lastId: number
			isDynamic: boolean
	  }

// 空标题和未知作者始终排在末尾，作者相同时按标题升序。
function playlistOrder(sort: PlaylistSort) {
	const direction = sort.order === 'asc' ? sql`ASC` : sql`DESC`
	const title = sql`coalesce(t.title, '') = '' ASC, t.title COLLATE BB_ZH`

	switch (sort.field) {
		case 'title':
			return sql`${title} ${direction}`
		case 'artist':
			return sql`coalesce(a.name, '') = '' ASC, nullif(a.name, '') COLLATE BB_ZH ${direction}, ${title} ASC`
		case 'duration':
			return sql`coalesce(t.duration, 0) ${direction}`
		case 'custom':
			return sql`pt.sort_key DESC`
	}
}

/**
 * 对于内部 tracks 的增删改操作只有 local playlist 才可以，注意方法名。
 */
export class PlaylistService {
	constructor(
		private readonly db: DatabaseConnection,
		private readonly trackService: TrackService,
		private readonly traceParent?: TraceParent,
	) {}

	/**
	 * 返回一个使用新数据库连接（例如事务）的新实例。
	 * @param conn - 新的数据库连接或事务。
	 * @returns 一个新的实例。
	 */
	withDB(conn: DatabaseConnection) {
		return new PlaylistService(
			conn,
			this.trackService.withDB(conn),
			this.traceParent,
		)
	}

	/**
	 * 返回一个把数据库 span 挂到指定 parent 下的新实例。
	 * @param parent - 当前业务流程的 span，为空时不产生 span。
	 * @returns 一个新的实例。
	 */
	withTrace(parent: TraceParent) {
		return new PlaylistService(
			this.db,
			this.trackService.withTrace(parent),
			parent,
		)
	}

	private parseDynamicCursor(cursor?: {
		lastSortKey: string
		createdAt: number
		lastId: number
	}) {
		if (!cursor) return undefined

		const separatorIndex = cursor.lastSortKey.indexOf('|')

		if (separatorIndex < 0) return undefined

		const sourcePosition = Number(cursor.lastSortKey.slice(0, separatorIndex))
		const sourceSortKey = cursor.lastSortKey.slice(separatorIndex + 1)

		if (!Number.isFinite(sourcePosition) || !sourceSortKey) return undefined

		return {
			sourcePosition,
			sourceSortKey,
			createdAt: cursor.createdAt,
			lastId: cursor.lastId,
		}
	}

	private mapDynamicPlaylistTrackRow(
		row: DynamicPlaylistTrackSqlRow,
	): PlaylistTrackRow {
		return {
			playlistId: 0,
			trackId: row.trackId,
			sortKey: row.sortKey,
			createdAt: new Date(row.createdAt),
			track: {
				id: row.trackId,
				uniqueKey: row.trackUniqueKey,
				title: row.trackTitle,
				artistId: row.trackArtistId,
				coverUrl: row.trackCoverUrl,
				duration: row.trackDuration,
				playbackRange: row.trackPlaybackRange
					? JSON.parse(row.trackPlaybackRange)
					: null,
				createdAt: new Date(row.trackCreatedAt),
				source: row.trackSource,
				updatedAt: new Date(row.trackUpdatedAt),
				artist:
					row.artistId === null || row.artistName === null
						? null
						: {
								id: row.artistId,
								name: row.artistName,
								avatarUrl: row.artistAvatarUrl,
								signature: row.artistSignature,
								source: row.artistSource ?? 'local',
								remoteId: row.artistRemoteId,
								createdAt: new Date(row.artistCreatedAt ?? 0),
								updatedAt: new Date(row.artistUpdatedAt ?? 0),
							},
				bilibiliMetadata:
					row.bilibiliTrackId === null || row.bilibiliBvid === null
						? null
						: {
								trackId: row.bilibiliTrackId,
								bvid: row.bilibiliBvid,
								cid: row.bilibiliCid,
								isMultiPage: Boolean(row.bilibiliIsMultiPage),
								mainTrackTitle: row.bilibiliMainTrackTitle,
								videoIsValid: Boolean(row.bilibiliVideoIsValid),
							},
				localMetadata:
					row.localTrackId === null || row.localPath === null
						? null
						: {
								trackId: row.localTrackId,
								localPath: row.localPath,
							},
			},
		}
	}

	private dynamicPlaylistRowsCte(playlistId: number) {
		return sql`
			WITH ranked_tracks AS (
				SELECT
					pt.track_id,
					dps.position AS source_position,
					pt.sort_key AS source_sort_key,
					(dps.position || '|' || pt.sort_key) AS sort_key,
					pt.created_at,
					ROW_NUMBER() OVER (
						PARTITION BY pt.track_id
						ORDER BY dps.position ASC, pt.sort_key DESC, pt.created_at DESC, pt.track_id DESC
					) AS row_number
				FROM ${schema.dynamicPlaylistSources} AS dps
				JOIN ${schema.playlistTracks} AS pt
					ON pt.playlist_id = dps.source_playlist_id
				WHERE dps.playlist_id = ${playlistId}
			),
			dynamic_tracks AS (
				SELECT *
				FROM ranked_tracks
				WHERE row_number = 1
			)
		`
	}

	// 只为用户选择的排序生成一次 ID 顺序。分页共享这份快照，避免每翻一页重排全表。
	private async orderedPlaylistIds(
		playlistId: number,
		sort: PlaylistSort,
		query?: string,
	) {
		const playlist = await this.getPlaylistType(playlistId)

		if (!playlist) throw createPlaylistNotFound(playlistId)

		const dynamic = playlist.type === 'dynamic'
		const search = query?.trim().toLowerCase()

		const result = await this.db.get<{ ids: string }>(sql`
			${dynamic ? this.dynamicPlaylistRowsCte(playlistId) : sql``}
			SELECT json_group_array(track_id) AS ids FROM (
				SELECT pt.track_id
				FROM ${dynamic ? sql`dynamic_tracks` : schema.playlistTracks} AS pt
				JOIN ${schema.tracks} AS t ON t.id = pt.track_id
				${sort.field === 'artist' ? sql`LEFT JOIN ${schema.artists} AS a ON a.id = t.artist_id` : sql``}
				WHERE ${dynamic ? sql`1` : sql`pt.playlist_id = ${playlistId}`}
				${search ? sql`AND lower(t.title) LIKE ${'%' + search + '%'}` : sql``}
				ORDER BY ${playlistOrder(sort)},
					${dynamic ? sql`pt.source_position ASC, pt.source_sort_key DESC` : sql`pt.sort_key DESC`},
					pt.created_at DESC, pt.track_id DESC
			)
		`)

		// SAFETY: json_group_array 只聚合非空的整数主键 track_id。
		return JSON.parse(result?.ids ?? '[]') as number[]
	}

	private async sortedTracks(ids: number[]) {
		if (!ids.length) return []

		// 播放全部可能超出 SQLite 的绑定参数上限，统一把 ID 作为一个 JSON 参数传入。
		const rows = await this.db.query.tracks.findMany({
			where: {
				RAW: (tracks) =>
					sql`${tracks.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
			},
			with: { artist: true, bilibiliMetadata: true, localMetadata: true },
		})

		const byId = new Map(rows.map((row) => [row.id, row]))
		const tracks: Track[] = []

		for (const id of ids) {
			const row = byId.get(id)

			if (!row) continue

			const track = this.trackService.formatTrack(row)

			if (!track) throw new ServiceError(`格式化歌曲 ${id} 失败`)
			tracks.push(track)
		}

		return tracks
	}

	private getSortedTracks(
		playlistId: number,
		sort: PlaylistSort,
		query?: string,
	) {
		return ResultAsync.fromPromise(
			this.orderedPlaylistIds(playlistId, sort, query).then((ids) =>
				this.sortedTracks(ids),
			),
			(error) =>
				error instanceof ServiceError
					? error
					: new DatabaseError('读取排序歌单失败', { cause: error }),
		)
	}

	private async queryDynamicPlaylistTrackRows({
		playlistId,
		query,
		limit,
		cursor,
	}: {
		playlistId: number
		query?: string
		limit?: number
		cursor?: {
			lastSortKey: string
			createdAt: number
			lastId: number
		}
	}): Promise<PlaylistTrackRow[]> {
		const trimmed = query?.trim().toLowerCase()
		const likeQuery = trimmed ? `%${trimmed}%` : undefined
		const parsedCursor = this.parseDynamicCursor(cursor)

		const rows = await this.db.all<DynamicPlaylistTrackSqlRow>(sql`
			${this.dynamicPlaylistRowsCte(playlistId)}
			SELECT
				dt.source_position AS sourcePosition,
				dt.track_id AS trackId,
				dt.source_sort_key AS sourceSortKey,
				dt.sort_key AS sortKey,
				dt.created_at AS createdAt,
				t.unique_key AS trackUniqueKey,
				t.title AS trackTitle,
				t.artist_id AS trackArtistId,
				t.cover_url AS trackCoverUrl,
				t.duration AS trackDuration,
				t.playback_range AS trackPlaybackRange,
				t.created_at AS trackCreatedAt,
				t.source AS trackSource,
				t.updated_at AS trackUpdatedAt,
				a.id AS artistId,
				a.name AS artistName,
				a.avatar_url AS artistAvatarUrl,
				a.signature AS artistSignature,
				a.source AS artistSource,
				a.remote_id AS artistRemoteId,
				a.created_at AS artistCreatedAt,
				a.updated_at AS artistUpdatedAt,
				bm.track_id AS bilibiliTrackId,
				bm.bvid AS bilibiliBvid,
				bm.cid AS bilibiliCid,
				bm.is_multi_page AS bilibiliIsMultiPage,
				bm.main_track_title AS bilibiliMainTrackTitle,
				bm.video_is_valid AS bilibiliVideoIsValid,
				lm.track_id AS localTrackId,
				lm.local_path AS localPath
			FROM dynamic_tracks AS dt
			JOIN ${schema.tracks} AS t
				ON t.id = dt.track_id
			LEFT JOIN ${schema.artists} AS a
				ON a.id = t.artist_id
			LEFT JOIN ${schema.bilibiliMetadata} AS bm
				ON bm.track_id = t.id
			LEFT JOIN ${schema.localMetadata} AS lm
				ON lm.track_id = t.id
			WHERE
				${likeQuery === undefined ? sql`1 = 1` : sql`lower(t.title) LIKE ${likeQuery}`}
				AND ${
					parsedCursor === undefined
						? sql`1 = 1`
						: sql`(
								dt.source_position > ${parsedCursor.sourcePosition}
								OR (
									dt.source_position = ${parsedCursor.sourcePosition}
									AND (
										dt.source_sort_key < ${parsedCursor.sourceSortKey}
										OR (
											dt.source_sort_key = ${parsedCursor.sourceSortKey}
											AND dt.created_at < ${parsedCursor.createdAt}
										)
										OR (
											dt.source_sort_key = ${parsedCursor.sourceSortKey}
											AND dt.created_at = ${parsedCursor.createdAt}
											AND dt.track_id < ${parsedCursor.lastId}
										)
									)
								)
							)`
				}
			ORDER BY
				dt.source_position ASC,
				dt.source_sort_key DESC,
				dt.created_at DESC,
				dt.track_id DESC
			${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
		`)

		return rows.map((row) => this.mapDynamicPlaylistTrackRow(row))
	}

	private async getDynamicPlaylistStats(
		playlistId: number,
	): Promise<DynamicPlaylistStats> {
		const row = await this.db.get<DynamicPlaylistStats>(sql`
			${this.dynamicPlaylistRowsCte(playlistId)}
			SELECT
				COUNT(dt.track_id) AS itemCount,
				COUNT(
					CASE
						WHEN bm.video_is_valid IS NOT false THEN dt.track_id
					END
				) AS validTrackCount,
				COALESCE(SUM(
					CASE
						WHEN bm.video_is_valid IS NOT false THEN t.duration
						ELSE 0
					END
				), 0) AS totalDuration
			FROM dynamic_tracks AS dt
			JOIN ${schema.tracks} AS t
				ON t.id = dt.track_id
			LEFT JOIN ${schema.bilibiliMetadata} AS bm
				ON bm.track_id = t.id
		`)

		return {
			itemCount: row?.itemCount ?? 0,
			validTrackCount: row?.validTrackCount ?? 0,
			totalDuration: row?.totalDuration ?? 0,
		}
	}

	private async getDynamicPlaylistCounts(playlistIds: number[]) {
		const uniqueIds = Array.from(new Set(playlistIds))

		if (uniqueIds.length === 0) return new Map<number, number>()

		const rows = await this.db.all<{ playlistId: number; itemCount: number }>(
			sql`
				WITH ranked_tracks AS (
					SELECT
						dps.playlist_id,
						pt.track_id,
						ROW_NUMBER() OVER (
							PARTITION BY dps.playlist_id, pt.track_id
							ORDER BY dps.position ASC, pt.sort_key DESC, pt.created_at DESC, pt.track_id DESC
						) AS row_number
					FROM ${schema.dynamicPlaylistSources} AS dps
					JOIN ${schema.playlistTracks} AS pt
						ON pt.playlist_id = dps.source_playlist_id
					WHERE dps.playlist_id IN (${sql.join(
						uniqueIds.map((id) => sql`${id}`),
						sql`, `,
					)})
				)
				SELECT playlist_id AS playlistId, COUNT(track_id) AS itemCount
				FROM ranked_tracks
				WHERE row_number = 1
				GROUP BY playlist_id
			`,
		)

		return new Map(
			uniqueIds.map((id) => [
				id,
				rows.find((row) => row.playlistId === id)?.itemCount ?? 0,
			]),
		)
	}

	/**
	 * 创建一个新的播放列表。
	 * @param payload - 创建播放列表所需的数据。
	 * @returns ResultAsync 包含成功创建的 Playlist 或一个错误。
	 */
	public createPlaylist(
		payload: CreatePlaylistPayload,
	): ResultAsync<
		typeof schema.playlists.$inferSelect,
		DatabaseError | ServiceError
	> {
		return ResultAsync.fromPromise(
			(async () => {
				const insertValues: typeof schema.playlists.$inferInsert = {
					title: payload.title,
					authorId: payload.authorId ?? null,
					description: payload.description ?? null,
					coverUrl: payload.coverUrl ?? null,
					type: payload.type,
					remoteSyncId: payload.remoteSyncId ?? null,
					shareId: payload.shareId ?? null,
					shareRole: payload.shareRole ?? null,
					lastShareSyncAt:
						payload.lastShareSyncAt === undefined
							? undefined
							: payload.lastShareSyncAt === null
								? null
								: new Date(payload.lastShareSyncAt),
				}

				const [result] = await traceSpan(
					this.traceParent,
					dbSpan('INSERT', 'playlists', 'playlist'),
					() =>
						this.db.insert(schema.playlists).values(insertValues).returning(),
				)

				return result
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('创建播放列表失败', { cause: e }),
		).andThen((result) => {
			return okAsync(result)
		})
	}

	/**
	 * 更新一个播放列表元数据。
	 * @param playlistId - 要更新的播放列表的 ID。
	 * @param payload - 更新所需的数据。
	 * @returns ResultAsync 包含更新后的 Playlist 或一个错误。
	 */
	public setPlayerPreference(
		playlistId: number,
		preference: Playlist['playerPreference'],
	) {
		return ResultAsync.fromPromise(
			(async () => {
				const [updated] = await this.db
					.update(schema.playlists)
					.set({ playerPreference: preference })
					.where(eq(schema.playlists.id, playlistId))
					.returning()

				if (!updated) throw createPlaylistNotFound(playlistId)

				return updated
			})(),
			(e) => new DatabaseError('更新播放器偏好失败', { cause: e }),
		)
	}

	public updatePlaylistMetadata(
		playlistId: number,
		payload: UpdatePlaylistPayload,
	): ResultAsync<
		typeof schema.playlists.$inferSelect,
		DatabaseError | ServiceError
	> {
		return ResultAsync.fromPromise(
			(async () => {
				// 验证播放列表是否存在
				const existing = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist.exist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId },
						}),
				)

				if (!existing) {
					throw createPlaylistNotFound(playlistId)
				}

				const [updated] = await traceSpan(
					this.traceParent,
					dbSpan('UPDATE', 'playlists', 'playlist'),
					() =>
						this.db
							.update(schema.playlists)
							.set({
								title: payload.title ?? undefined,
								description: payload.description,
								coverUrl: payload.coverUrl,
								shareId: payload.shareId,
								shareRole: payload.shareRole,
								lastShareSyncAt: payload.lastShareSyncAt
									? new Date(payload.lastShareSyncAt)
									: payload.lastShareSyncAt === null
										? null
										: undefined,
								isPinned: payload.isPinned ?? undefined,
							})
							.where(eq(schema.playlists.id, playlistId))
							.returning(),
				)

				return updated
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError(`更新播放列表 ${playlistId} 失败`, {
							cause: e,
						}),
		)
	}

	/**
	 * 删除一个播放列表。
	 * @param playlistId - 要删除的播放列表的 ID。
	 * @returns ResultAsync 包含删除的 ID 或一个错误。
	 */
	public deletePlaylist(
		playlistId: number,
	): ResultAsync<{ deletedId: number }, DatabaseError | ServiceError> {
		return ResultAsync.fromPromise(
			(async () => {
				// 验证播放列表是否存在
				const existing = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist.exist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId },
							columns: { id: true },
						}),
				)

				if (!existing) {
					throw createPlaylistNotFound(playlistId)
				}

				const [deleted] = await traceSpan(
					this.traceParent,
					dbSpan('DELETE', 'playlists', 'playlist'),
					() =>
						this.db
							.delete(schema.playlists)
							.where(eq(schema.playlists.id, playlistId))
							.returning({ deletedId: schema.playlists.id }),
				)

				return deleted
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError(`删除播放列表 ${playlistId} 失败`, {
							cause: e,
						}),
		)
	}

	/**
	 * 批量添加 tracks 到本地播放列表。
	 * 新 track 总是追加到末尾（sort_key 最大值）。
	 */
	public addManyTracksToLocalPlaylist(
		playlistId: number,
		trackIds: number[],
	): ResultAsync<
		(typeof schema.playlistTracks.$inferSelect)[],
		DatabaseError | ServiceError
	> {
		if (trackIds.length === 0) {
			return okAsync([])
		}

		return ResultAsync.fromPromise(
			(async () => {
				// 验证播放列表是否存在且为 local
				const playlist = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist.exist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId, type: 'local' },
							columns: { id: true, itemCount: true },
						}),
				)

				if (!playlist) {
					throw createPlaylistNotFound(playlistId)
				}

				// 获取当前最大 sort_key（DESC 排序下，最大值对应最新加入的歌曲）
				const maxKeyResult = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlist_tracks', 'max_sort_key'),
					() =>
						this.db
							.select({
								maxKey: sql<
									string | null
								>`MAX(${schema.playlistTracks.sortKey})`,
							})
							.from(schema.playlistTracks)
							.where(eq(schema.playlistTracks.playlistId, playlistId)),
				)

				let prevKey: string | null = maxKeyResult[0].maxKey ?? null

				// 构造批量插入的行，每条用 generateKeyBetween(prevKey, null) 追加到末端
				const values = trackIds.map((tid) => {
					const sortKey = generateKeyBetween(prevKey, null)
					prevKey = sortKey

					return {
						playlistId,
						trackId: tid,
						sortKey,
					}
				})

				// 批量插入（忽略已存在的）
				const inserted = await traceSpan(
					this.traceParent,
					dbSpan('INSERT', 'playlist_tracks', 'playlist_tracks'),
					() =>
						this.db
							.insert(schema.playlistTracks)
							.values(values)
							.onConflictDoNothing({
								target: [
									schema.playlistTracks.playlistId,
									schema.playlistTracks.trackId,
								],
							})
							.returning(),
				)

				// 更新播放列表的 itemCount（+ 成功插入的数量）
				if (inserted.length > 0) {
					await traceSpan(
						this.traceParent,
						dbSpan('UPDATE', 'playlists', 'playlist.item_count'),
						() =>
							this.db
								.update(schema.playlists)
								.set({
									itemCount: sql`${schema.playlists.itemCount} + ${inserted.length}`,
								})
								.where(eq(schema.playlists.id, playlistId)),
					)
				}

				return inserted
			})(),
			(e) => new DatabaseError('批量添加歌曲到播放列表失败', { cause: e }),
		)
	}

	/**
	 * 从本地播放列表批量移除歌曲
	 * @param playlistId - 目标播放列表的 ID。
	 * @param trackIdList - 要移除的歌曲的 ID 们
	 * @returns [removedTrackIds, missingTrackIds] 分别为被移除的 ID 和不在播放列表中的 ID
	 */
	public batchRemoveTracksFromLocalPlaylist(
		playlistId: number,
		trackIdList: number[],
	): ResultAsync<
		{ removedTrackIds: number[]; missingTrackIds: number[] },
		DatabaseError | ServiceError
	> {
		return ResultAsync.fromPromise(
			(async () => {
				if (trackIdList.length === 0) {
					return { removedTrackIds: [], missingTrackIds: [] }
				}

				// 验证播放列表是否存在且为 'local'
				const playlist = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist.exist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId, type: 'local' },
							columns: { id: true },
						}),
				)

				if (!playlist) {
					throw createPlaylistNotFound(playlistId)
				}

				// 2) 分批删除关联记录，避免全选大歌单时超过 SQLite 参数上限。
				const deletedLinks: { trackId: number }[] = []
				const chunkSize = 500

				for (let start = 0; start < trackIdList.length; start += chunkSize) {
					const trackIds = trackIdList.slice(start, start + chunkSize)

					const deletedChunk = await traceSpan(
						this.traceParent,
						dbSpan('DELETE', 'playlist_tracks', 'playlist_tracks'),
						() =>
							this.db
								.delete(schema.playlistTracks)
								.where(
									and(
										eq(schema.playlistTracks.playlistId, playlistId),
										inArray(schema.playlistTracks.trackId, trackIds),
									),
								)
								.returning({ trackId: schema.playlistTracks.trackId }),
					)

					deletedLinks.push(...deletedChunk)
				}

				const removedTrackIds = deletedLinks.map((x) => x.trackId)
				const removedCount = removedTrackIds.length

				if (removedCount === 0) {
					throw createTrackNotInPlaylist(trackIdList[0], playlistId)
				}

				// 更新 itemCount（不小于 0）
				await traceSpan(
					this.traceParent,
					dbSpan('UPDATE', 'playlists', 'playlist.item_count'),
					() =>
						this.db
							.update(schema.playlists)
							.set({
								itemCount: sql`MAX(0, ${schema.playlists.itemCount} - ${removedCount})`,
							})
							.where(eq(schema.playlists.id, playlistId)),
				)

				// 计算 missing 列表（传入但未删除，说明本就不在该列表）
				const removedSet = new Set(removedTrackIds)
				const missingTrackIds = trackIdList.filter((id) => !removedSet.has(id))

				return { removedTrackIds, missingTrackIds }
			})(),
			(e) => {
				if (e instanceof ServiceError) return e

				return new DatabaseError('从播放列表批量移除歌曲的事务失败', {
					cause: e,
				})
			},
		)
	}

	/**
	 * 在本地播放列表中移动单个歌曲的位置（fractional indexing）。
	 * 只需知道目标槽位两侧的 sort_key 即可，单行写入，无需移动其他行。
	 *
	 * @param playlistId - 目标播放列表的 ID。
	 * @param payload - 包含 trackId 和目标位置前后两项的 sortKey。
	 * @returns ResultAsync
	 */
	public reorderSingleLocalPlaylistTrack(
		playlistId: number,
		payload: ReorderLocalPlaylistTrackPayload,
	): ResultAsync<true, DatabaseError | ServiceError> {
		const { trackId, prevSortKey, nextSortKey } = payload

		return ResultAsync.fromPromise(
			(async () => {
				const playlist = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist.exist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId, type: 'local' },
							columns: { id: true },
						}),
				)

				if (!playlist) {
					throw createPlaylistNotFound(playlistId)
				}

				// 前置校验：prevSortKey 必须小于 nextSortKey
				if (
					prevSortKey !== null &&
					nextSortKey !== null &&
					prevSortKey >= nextSortKey
				) {
					throw new ServiceError(
						`Invalid sort keys: prevSortKey must be less than nextSortKey (got "${prevSortKey}" >= "${nextSortKey}")`,
					)
				}

				// 生成新的 sort_key（在 prevSortKey 和 nextSortKey 之间）
				const newSortKey = generateKeyBetween(prevSortKey, nextSortKey)

				await traceSpan(
					this.traceParent,
					dbSpan('UPDATE', 'playlist_tracks', 'playlist_track.sort_key'),
					() =>
						this.db
							.update(schema.playlistTracks)
							.set({ sortKey: newSortKey })
							.where(
								and(
									eq(schema.playlistTracks.playlistId, playlistId),
									eq(schema.playlistTracks.trackId, trackId),
								),
							),
				)

				return true as const
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('重排序播放列表歌曲失败', {
							cause: e,
						}),
		)
	}

	private getPlaylistType(playlistId: number) {
		return traceSpan(
			this.traceParent,
			dbSpan('SELECT', 'playlists', 'playlist.type'),
			async (span) => {
				if (!span || !('$client' in this.db)) {
					return this.db.query.playlists.findFirst({
						columns: { type: true },
						where: { id: playlistId },
					})
				}

				// 通用 db span 保留总耗时。各阶段记录 JS 等待时间，包含原生调度和回传。
				const measure = async <T>(
					phase: 'prepare' | 'execute' | 'get_first' | 'finalize',
					run: () => Promise<T>,
				) => {
					const startedAt = performance.now()

					try {
						return await run()
					} finally {
						span.setAttribute(
							`bbplayer.db.${phase}_ms`,
							performance.now() - startedAt,
						)
					}
				}

				const client = this.db.$client

				const statement = await measure('prepare', () =>
					client.prepareAsync(
						'SELECT type FROM playlists WHERE id = ? LIMIT 1',
					),
				)

				try {
					type PlaylistTypeRow = Pick<
						typeof schema.playlists.$inferSelect,
						'type'
					>

					const result = await measure('execute', () =>
						statement.executeAsync<PlaylistTypeRow>(playlistId),
					)

					return (
						(await measure('get_first', () => result.getFirstAsync())) ??
						undefined
					)
				} finally {
					await measure('finalize', () => statement.finalizeAsync())
				}
			},
		)
	}

	/**
	 * 获取播放列表中的所有歌曲
	 * @param playlistId - 目标播放列表的 ID。
	 * @returns ResultAsync
	 */
	public getPlaylistTracks(
		playlistId: number,
		sort?: PlaylistSort,
	): ResultAsync<Track[], DatabaseError | ServiceError> {
		if (sort && sort.field !== 'custom')
			return this.getSortedTracks(playlistId, sort)

		return ResultAsync.fromPromise(
			(async () => {
				const type = await this.getPlaylistType(playlistId)

				if (!type) throw createPlaylistNotFound(playlistId)

				if (type.type === 'dynamic') {
					return this.queryDynamicPlaylistTrackRows({ playlistId })
				}

				// 所有播放列表类型统一使用 DESC：位置越靠前的曲目 sort_key 越大
				return traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlist_tracks', 'playlist_tracks'),
					() =>
						this.db.query.playlistTracks.findMany({
							where: { playlistId: playlistId },
							orderBy: { sortKey: 'desc' },
							with: {
								track: {
									with: {
										artist: true,
										bilibiliMetadata: true,
										localMetadata: true,
									},
								},
							},
						}),
				)
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('获取播放列表歌曲的事务失败', {
							cause: e,
						}),
		).andThen((data) => {
			const newTracks = []

			for (const track of data) {
				const t = this.trackService.formatTrack(track.track)

				if (!t)
					return errAsync(
						new ServiceError(
							`在格式化歌曲：${track.track.id} 时出错，可能是原数据不存在或 source & metadata 不匹配`,
						),
					)
				newTracks.push(t)
			}

			return okAsync(newTracks)
		})
	}

	/**
	 * 获取所有 playlists
	 */
	public getAllPlaylists(): ResultAsync<
		(typeof schema.playlists.$inferSelect & {
			author: typeof schema.artists.$inferSelect | null
		})[],
		DatabaseError
	> {
		return ResultAsync.fromPromise(
			(async () => {
				const playlists = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlists'),
					() =>
						this.db.query.playlists.findMany({
							orderBy: { isPinned: 'desc', updatedAt: 'desc' },
							with: {
								author: true,
							},
						}),
				)

				const countMap = await this.getDynamicPlaylistCounts(
					playlists
						.filter((playlist) => playlist.type === 'dynamic')
						.map((playlist) => playlist.id),
				)

				return playlists.map((playlist) => {
					if (playlist.type !== 'dynamic') return playlist

					return {
						...playlist,
						itemCount: countMap.get(playlist.id) ?? 0,
					}
				})
			})(),
			(e) => new DatabaseError('获取所有 playlists 失败', { cause: e }),
		).andThen((playlists) => {
			return okAsync(playlists)
		})
	}

	/**
	 * 获取指定 playlist 的元数据
	 * @param playlistId
	 */
	public getPlaylistMetadata(playlistId: number): ResultAsync<
		| (typeof schema.playlists.$inferSelect & {
				author: typeof schema.artists.$inferSelect | null
		  } & {
				validTrackCount: number
				totalDuration: number
		  })
		| undefined,
		DatabaseError
	> {
		return ResultAsync.fromPromise(
			(async () => {
				// 一次查询同时拿到歌单与普通歌单的统计；dynamic 歌单的 playlist_tracks
				// 永远为空，子查询开销可忽略，统计改由 getDynamicPlaylistStats 覆盖
				const playlist = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { id: playlistId },
							with: {
								author: true,
							},
							extras: {
								validTrackCount: sql<number>`(
            SELECT COUNT(pt.track_id)
            FROM ${schema.playlistTracks} AS pt
            LEFT JOIN ${schema.bilibiliMetadata} AS bm
              ON pt.track_id = bm.track_id
            WHERE pt.playlist_id = ${playlistId}
              AND (bm.video_is_valid IS NOT false)
          )`.as('valid_track_count'),
								totalDuration: sql<number>`(
            SELECT COALESCE(SUM(t.duration), 0)
            FROM ${schema.playlistTracks} AS pt
            JOIN ${schema.tracks} AS t
              ON pt.track_id = t.id
            LEFT JOIN ${schema.bilibiliMetadata} AS bm
              ON pt.track_id = bm.track_id
            WHERE pt.playlist_id = ${playlistId}
              AND (bm.video_is_valid IS NOT false)
					)`.as('total_duration'),
							},
						}),
				)

				if (!playlist || playlist.type !== 'dynamic') return playlist

				const stats = await this.getDynamicPlaylistStats(playlistId)

				return {
					...playlist,
					itemCount: stats.itemCount,
					validTrackCount: stats.validTrackCount,
					totalDuration: stats.totalDuration,
				}
			})(),
			(e) => new DatabaseError('获取 playlist 元数据失败', { cause: e }),
		)
	}

	/**
	 * 根据 remoteSyncId 和 type 查找或创建一个本地同步的远程播放列表。
	 * @param payload - 创建播放列表所需的数据。
	 * @returns ResultAsync 包含找到的或新创建的 Playlist，或一个 DatabaseError。
	 */
	public findOrCreateRemotePlaylist(
		payload: CreatePlaylistPayload,
	): ResultAsync<
		typeof schema.playlists.$inferSelect,
		DatabaseError | ServiceError
	> {
		const { remoteSyncId, type } = payload

		if (!remoteSyncId || type === 'local' || type === 'dynamic') {
			return errAsync(
				createValidationError(
					'无效的 remoteSyncId 或 type，调用 findOrCreateRemotePlaylist 时必须提供 remoteSyncId 和非 local 的 type',
				),
			)
		}

		return ResultAsync.fromPromise(
			(async () => {
				const existingPlaylist = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'playlist'),
					() =>
						this.db.query.playlists.findFirst({
							where: { remoteSyncId, type },
						}),
				)

				if (existingPlaylist) {
					return existingPlaylist
				}

				const [newPlaylist] = await traceSpan(
					this.traceParent,
					dbSpan('INSERT', 'playlists', 'playlist'),
					() =>
						this.db
							.insert(schema.playlists)
							.values({
								title: payload.title,
								authorId: payload.authorId,
								description: payload.description,
								coverUrl: payload.coverUrl,
								type: payload.type,
								remoteSyncId: payload.remoteSyncId,
							})
							.returning(),
				)

				return newPlaylist
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('查找或创建播放列表的事务失败', {
							cause: e,
						}),
		)
	}

	/**
	 * 使用一个 track ID 数组**完全替换**一个播放列表的内容。并会更新播放列表的 itemCount 和 lastSyncedAt。
	 * @param playlistId 要设置的播放列表 ID。
	 * @param trackIds 有序的歌曲 ID 数组。
	 * @returns ResultAsync
	 */
	public replacePlaylistAllTracks(
		playlistId: number,
		trackIds: number[],
	): ResultAsync<true, DatabaseError> {
		return ResultAsync.fromPromise(
			(async () => {
				await traceSpan(
					this.traceParent,
					dbSpan('DELETE', 'playlist_tracks', 'playlist_tracks'),
					() =>
						this.db
							.delete(schema.playlistTracks)
							.where(eq(schema.playlistTracks.playlistId, playlistId)),
				)

				if (trackIds.length > 0) {
					// 倒序生成 sort_key：trackIds[0]（排列首位）获得最大的 sort_key
					// 与 local playlist 约定一致：位置越靠前 sort_key 越大，查询时统一使用 DESC
					let prevKey: string | null = null
					const sortKeys: string[] = new Array(trackIds.length)

					for (let i = trackIds.length - 1; i >= 0; i--) {
						sortKeys[i] = generateKeyBetween(prevKey, null)
						prevKey = sortKeys[i]!
					}

					const newPlaylistTracks = trackIds.map((id, i) => ({
						playlistId: playlistId,
						trackId: id,
						sortKey: sortKeys[i],
					}))

					await traceSpan(
						this.traceParent,
						dbSpan('INSERT', 'playlist_tracks', 'playlist_tracks'),
						() =>
							this.db.insert(schema.playlistTracks).values(newPlaylistTracks),
					)
				}

				await traceSpan(
					this.traceParent,
					dbSpan('UPDATE', 'playlists', 'playlist'),
					() =>
						this.db
							.update(schema.playlists)
							.set({
								itemCount: trackIds.length,
								lastSyncedAt: new Date(),
							})
							.where(eq(schema.playlists.id, playlistId)),
				)

				return true as const
			})(),
			(e) =>
				new DatabaseError(`设置播放列表歌曲失败 (ID: ${playlistId})`, {
					cause: e,
				}),
		)
	}

	/**
	 * 基于 type & remoteId 查询一个播放列表
	 * @param type
	 * @param remoteId
	 */
	public findPlaylistByTypeAndRemoteId(
		type: Playlist['type'],
		remoteId: number,
	): ResultAsync<
		| (typeof schema.playlists.$inferSelect & {
				trackLinks: (typeof schema.playlistTracks.$inferSelect)[]
		  })
		| undefined,
		DatabaseError
	> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan('SELECT', 'playlists', 'playlist'),
				() =>
					this.db.query.playlists.findFirst({
						where: { type, remoteSyncId: remoteId },
						with: {
							trackLinks: true,
						},
					}),
			),
			(e) => new DatabaseError('查询播放列表失败', { cause: e }),
		)
	}

	/**
	 * 根据 ID 获取播放列表
	 * @param playlistId
	 */
	public getPlaylistById(playlistId: number) {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan('SELECT', 'playlists', 'playlist'),
				() =>
					this.db.query.playlists.findFirst({
						where: { id: playlistId },
						with: {
							author: true,
							trackLinks: true,
						},
					}),
			),
			(e) => new DatabaseError('查询播放列表失败', { cause: e }),
		)
	}

	/**
	 * 获取动态合并歌单的源歌单 ID 列表（按追加顺序）。
	 */
	public getDynamicPlaylistSourceIds(
		playlistId: number,
	): ResultAsync<number[], DatabaseError> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan(
					'SELECT',
					'dynamic_playlist_sources',
					'dynamic_playlist_sources',
				),
				() =>
					this.db.query.dynamicPlaylistSources.findMany({
						where: { playlistId },
						orderBy: { position: 'asc' },
						columns: { sourcePlaylistId: true },
					}),
			),
			(e) => new DatabaseError('查询动态合并歌单来源失败', { cause: e }),
		).andThen((rows) => okAsync(rows.map((row) => row.sourcePlaylistId)))
	}

	/**
	 * 通过 uniqueKey 获取包含指定歌曲的所有本地播放列表
	 * @param uniqueKey:  track uniqueKey
	 */
	public getLocalPlaylistsContainingTrackByUniqueKey(
		uniqueKey: string,
	): ResultAsync<(typeof schema.playlists.$inferSelect)[], DatabaseError> {
		return this.trackService
			.findTrackIdsByUniqueKeys([uniqueKey])
			.andThen((trackIds) => {
				if (!trackIds.has(uniqueKey)) return okAsync([])

				return ResultAsync.fromPromise(
					traceSpan(
						this.traceParent,
						dbSpan('SELECT', 'playlists', 'playlists'),
						() =>
							this.db.query.playlists.findMany({
								where: {
									type: 'local',
									RAW: (playlists) =>
										inArray(
											playlists.id,
											this.db
												.select({
													playlistId: schema.playlistTracks.playlistId,
												})
												.from(schema.playlistTracks)
												.where(
													eq(
														schema.playlistTracks.trackId,
														trackIds.get(uniqueKey)!,
													),
												),
										),
								},
							}),
					),
					(e) =>
						new DatabaseError('获取包含该歌曲的本地播放列表失败', {
							cause: e,
						}),
				).andThen((playlists) => {
					return okAsync(playlists)
				})
			})
	}

	/**
	 * 获取包含指定歌曲的所有本地播放列表
	 * @param trackId:  track id（number）
	 */
	public getLocalPlaylistsContainingTrackById(
		trackId: number,
	): ResultAsync<(typeof schema.playlists.$inferSelect)[], DatabaseError> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan('SELECT', 'playlists', 'playlists'),
				() =>
					this.db.query.playlists.findMany({
						where: {
							type: 'local',
							RAW: (playlists) =>
								inArray(
									playlists.id,
									this.db
										.select({
											playlistId: schema.playlistTracks.playlistId,
										})
										.from(schema.playlistTracks)
										.where(eq(schema.playlistTracks.trackId, trackId)),
								),
						},
					}),
			),
			(e) =>
				new DatabaseError('获取包含该歌曲的本地播放列表失败', {
					cause: e,
				}),
		).andThen((playlists) => {
			return okAsync(playlists)
		})
	}

	public containsTrack(
		playlistId: number,
		uniqueKey: string,
	): ResultAsync<boolean, DatabaseError> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan(
					'SELECT',
					['playlist_tracks', 'tracks'],
					'playlist.contains_track',
				),
				async () => {
					const row = await this.db.get<{ present: number }>(sql`
						SELECT EXISTS (
							SELECT 1 FROM ${schema.playlistTracks}
							WHERE ${schema.playlistTracks.playlistId} = ${playlistId}
							AND ${schema.playlistTracks.trackId} = (
								SELECT ${schema.tracks.id} FROM ${schema.tracks}
								WHERE ${schema.tracks.uniqueKey} = ${uniqueKey}
							)
						) AS present
					`)

					return row?.present === 1
				},
			),
			(cause) => new DatabaseError('判断歌单是否包含歌曲失败', { cause }),
		)
	}

	/**
	 * 搜索播放列表
	 * @param query - 搜索关键词
	 */
	public searchPlaylists(query: string): ResultAsync<
		(typeof schema.playlists.$inferSelect & {
			author: typeof schema.artists.$inferSelect | null
		})[],
		DatabaseError
	> {
		const trimmed = query.trim()

		if (!trimmed) {
			return okAsync([])
		}

		return ResultAsync.fromPromise(
			(async () => {
				const playlists = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlists', 'search_playlists'),
					() =>
						this.db.query.playlists.findMany({
							where: { title: { like: `%${trimmed}%` } },
							orderBy: { isPinned: 'desc', updatedAt: 'desc' },
							with: {
								author: true,
							},
						}),
				)

				const countMap = await this.getDynamicPlaylistCounts(
					playlists
						.filter((playlist) => playlist.type === 'dynamic')
						.map((playlist) => playlist.id),
				)

				return playlists.map((playlist) => {
					if (playlist.type !== 'dynamic') return playlist

					return {
						...playlist,
						itemCount: countMap.get(playlist.id) ?? 0,
					}
				})
			})(),
			(e) => new DatabaseError('搜索播放列表失败', { cause: e }),
		)
	}

	/**
	 * 在某个 playlist 中依据名字搜索歌曲
	 * @param playlistId
	 * @param query
	 */
	public searchTrackInPlaylist(
		playlistId: number,
		query: string,
		sort?: PlaylistSort,
	): ResultAsync<Track[], DatabaseError | ServiceError> {
		if (sort && sort.field !== 'custom')
			return this.getSortedTracks(playlistId, sort, query)

		const q = `%${query.trim().toLowerCase()}%`

		return ResultAsync.fromPromise(
			(async () => {
				const playlist = await this.getPlaylistType(playlistId)

				if (!playlist) throw createPlaylistNotFound(playlistId)

				if (playlist.type === 'dynamic') {
					const rows = await this.queryDynamicPlaylistTrackRows({
						playlistId,
						query,
					})

					const tracks: Track[] = []

					for (const row of rows) {
						const track = this.trackService.formatTrack(row.track)

						if (!track) {
							throw new ServiceError(
								`在格式化歌曲：${row.track.id} 时出错，可能是原数据不存在或 source & metadata 不匹配`,
							)
						}

						tracks.push(track)
					}

					return tracks
				}

				const trackIdSubq = defaultDb
					.select({ id: schema.tracks.id })
					.from(schema.tracks)
					.leftJoin(
						schema.artists,
						eq(schema.tracks.artistId, schema.artists.id),
					)
					.where(like(sql`lower(${schema.tracks.title})`, q))

				const rows = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlist_tracks', 'playlist_tracks'),
					() =>
						defaultDb.query.playlistTracks.findMany({
							where: {
								playlistId,
								RAW: (playlistTracks) =>
									inArray(playlistTracks.trackId, trackIdSubq),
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
							orderBy: { sortKey: 'desc' },
						}),
				)

				const newTracks = []

				for (const row of rows) {
					const t = this.trackService.formatTrack(row.track)

					if (!t)
						throw new ServiceError(
							`在格式化歌曲：${row.track.id} 时出错，可能是原数据不存在或 source & metadata 不匹配`,
						)
					newTracks.push(t)
				}

				return newTracks
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('搜索歌曲失败', { cause: e }),
		)
	}

	/**
	 * 游标分页的获取播放列表中歌曲
	 *
	 * @param options - 分页选项
	 * @param options.playlistId - 目标播放列表的 ID。
	 * @param options.initialLimit - 如果是第一页，使用的数量限制（如无则为 limit）
	 * @param options.limit - 每次获取的数量
	 * @param options.cursor - 上一页最后一条记录的游标。
	 * 如果是第一页，则为 undefined。
	 * @returns ResultAsync 包含歌曲列表和下一个游标
	 */
	public getPlaylistTracksPaginated(options: {
		sort?: PlaylistSort
		playlistId: number
		initialLimit?: number
		limit: number
		cursor: PlaylistTracksCursor | undefined
	}): ResultAsync<
		{
			tracks: Track[]
			sortKeys: string[]
			nextCursor?: PlaylistTracksCursor
			nextPageFirstSortKey?: string
		},
		DatabaseError | ServiceError
	> {
		const { limit, cursor, playlistId, initialLimit, sort } = options

		const effectiveLimit = cursor ? limit : (initialLimit ?? limit)

		if (sort && sort.field !== 'custom') {
			const snapshot = cursor && 'orderedIds' in cursor ? cursor : undefined

			return ResultAsync.fromPromise(
				(async () => {
					const orderedIds =
						snapshot?.orderedIds ??
						(await this.orderedPlaylistIds(playlistId, sort))

					const offset = snapshot?.offset ?? 0
					const nextOffset = offset + effectiveLimit

					const tracks = await this.sortedTracks(
						orderedIds.slice(offset, nextOffset),
					)

					return {
						tracks,
						sortKeys: [],
						nextCursor:
							nextOffset < orderedIds.length
								? { orderedIds, offset: nextOffset }
								: undefined,
					}
				})(),
				(error) =>
					error instanceof ServiceError
						? error
						: new DatabaseError('读取排序歌单失败', { cause: error }),
			)
		}

		if (cursor && 'orderedIds' in cursor)
			return errAsync(new ServiceError('无效的歌单分页游标'))

		return ResultAsync.fromPromise(
			(async () => {
				let isDynamic: boolean

				if (cursor) {
					isDynamic = cursor.isDynamic
				} else {
					const playlist = await this.getPlaylistType(playlistId)

					if (!playlist) throw createPlaylistNotFound(playlistId)
					isDynamic = playlist.type === 'dynamic'
				}

				if (isDynamic) {
					const rows = await this.queryDynamicPlaylistTrackRows({
						playlistId,
						limit: effectiveLimit + 1,
						cursor,
					})

					return { rows, isDynamic }
				}

				// 所有播放列表类型统一使用 DESC：位置越靠前的曲目 sort_key 越大
				const sortDirection = desc
				const operator = lt

				// RQB 会给主表起别名，条件和排序必须用回调拿到的别名表来引用列
				type PlaylistTracksTable = typeof schema.playlistTracks

				const orderBy = (playlistTracks: PlaylistTracksTable) => [
					sortDirection(playlistTracks.sortKey),
					sortDirection(playlistTracks.createdAt),
					sortDirection(playlistTracks.trackId),
				]

				const buildWhere = (playlistTracks: PlaylistTracksTable) => {
					const whereClauses: (SQL | undefined)[] = [
						eq(playlistTracks.playlistId, playlistId),
					]

					if (cursor) {
						const { lastSortKey, createdAt, lastId } = cursor
						const dateObj = new Date(createdAt)

						whereClauses.push(
							or(
								operator(playlistTracks.sortKey, lastSortKey),
								and(
									eq(playlistTracks.sortKey, lastSortKey),
									operator(playlistTracks.createdAt, dateObj),
								),
								and(
									eq(playlistTracks.sortKey, lastSortKey),
									eq(playlistTracks.createdAt, dateObj),
									operator(playlistTracks.trackId, lastId),
								),
							),
						)
					}

					// whereClauses 至少有 playlistId 条件，不会是空的
					return and(...whereClauses) ?? EmptyFilter
				}

				const rows = await traceSpan(
					this.traceParent,
					dbSpan('SELECT', 'playlist_tracks', 'playlist_tracks.paginated'),
					() =>
						this.db.query.playlistTracks.findMany({
							where: { RAW: buildWhere },
							orderBy,
							limit: effectiveLimit + 1,
							with: {
								track: {
									with: {
										artist: true,
										bilibiliMetadata: true,
										localMetadata: true,
									},
								},
							},
						}),
				)

				return { rows, isDynamic }
			})(),
			(e) =>
				e instanceof ServiceError
					? e
					: new DatabaseError('分页获取播放列表歌曲的事务失败', {
							cause: e,
						}),
		).andThen(({ rows, isDynamic }) => {
			const newTracks: Track[] = []
			const sortKeys: string[] = []

			for (const pt of rows) {
				const t = this.trackService.formatTrack(pt.track)

				if (!t) {
					return errAsync(
						new ServiceError(
							`在格式化歌曲：${pt.track.id} 时出错，可能是原数据不存在或 source & metadata 不匹配`,
						),
					)
				}

				newTracks.push(t)
				sortKeys.push(pt.sortKey)
			}

			let nextCursor
			let nextPageFirstSortKey
			const hasMore = rows.length === effectiveLimit + 1

			if (hasMore) {
				const lastItem = rows[effectiveLimit - 1]
				nextCursor = {
					lastSortKey: lastItem.sortKey,
					createdAt: lastItem.createdAt.getTime(),
					lastId: lastItem.trackId,
					isDynamic,
				}
				nextPageFirstSortKey = rows[effectiveLimit].sortKey
			}

			return okAsync({
				tracks: hasMore ? newTracks.slice(0, effectiveLimit) : newTracks,
				sortKeys: hasMore ? sortKeys.slice(0, effectiveLimit) : sortKeys,
				nextCursor,
				nextPageFirstSortKey,
			})
		})
	}

	/**
	 * 根据 shareId（后端 UUID）查找本地歌单
	 */
	public findPlaylistByShareId(
		shareId: string,
	): ResultAsync<typeof schema.playlists.$inferSelect | false, DatabaseError> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan('SELECT', 'playlists', 'playlist.by_share_id'),
				() =>
					this.db.query.playlists.findFirst({
						where: { shareId: shareId },
					}),
			),
			(e) => new DatabaseError('根据 shareId 查找歌单失败', { cause: e }),
		).andThen((playlist) => {
			if (!playlist) return okAsync(false as const)

			return okAsync(playlist)
		})
	}

	/**
	 * 获取所有已共享（shareId 不为 null）的本地歌单
	 */
	public getSharedPlaylists(): ResultAsync<
		(typeof schema.playlists.$inferSelect)[],
		DatabaseError
	> {
		return ResultAsync.fromPromise(
			traceSpan(
				this.traceParent,
				dbSpan('SELECT', 'playlists', 'playlists.shared'),
				() =>
					this.db.query.playlists.findMany({
						where: { RAW: (p, { isNotNull }) => isNotNull(p.shareId) },
					}),
			),
			(e) => new DatabaseError('获取共享歌单列表失败', { cause: e }),
		)
	}
}

export const playlistService = new PlaylistService(
	defaultDb,
	trackServiceInstance,
)
