import { eq } from 'drizzle-orm'
import { ResultAsync, errAsync } from 'neverthrow'

import { api as bbplayerApiInstance } from '@/lib/api/bbplayer/client'
import defaultDb, { type DatabaseConnection } from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { createFacadeError } from '@/lib/errors/facade'
import { createValidationError } from '@/lib/errors/service'
import {
	artistService as artistServiceInstance,
	type ArtistService,
} from '@/lib/services/artistService'
import generateUniqueTrackKey from '@/lib/services/genKey'
import {
	playlistService as playlistServiceInstance,
	type PlaylistService,
} from '@/lib/services/playlistService'
import {
	trackService as trackServiceInstance,
	type TrackService,
} from '@/lib/services/trackService'
import type { TraceParent } from '@/lib/tracing'
import { playlistSyncWorker } from '@/lib/workers/PlaylistSyncWorker'
import type { CreateArtistPayload } from '@/types/services/artist'
import type {
	ReorderLocalPlaylistTrackPayload,
	UpdatePlaylistPayload,
} from '@/types/services/playlist'
import type { CreateTrackPayload } from '@/types/services/track'
import log from '@/utils/log'

type BbplayerApiClient = typeof bbplayerApiInstance

const logger = log.extend('Facade')

export class PlaylistFacade {
	constructor(
		private readonly trackService: TrackService,
		private readonly playlistService: PlaylistService,
		private readonly artistService: ArtistService,
		private readonly db: DatabaseConnection,
		private readonly bbplayerApi: BbplayerApiClient,
	) {}

	/**
	 * 返回一个把数据库 span 挂到指定 parent 下的新实例。
	 * @param parent - 当前业务流程的 span，为空时不产生 span。
	 * @returns 一个新的实例。
	 */
	withTrace(parent: TraceParent) {
		return new PlaylistFacade(
			this.trackService.withTrace(parent),
			this.playlistService.withTrace(parent),
			this.artistService.withTrace(parent),
			this.db,
			this.bbplayerApi,
		)
	}

	/**
	 * 复制一份 playlist，新复制的 playlist 类型为 local，且 author&remoteSyncId 为 null
	 * @param playlistId remote playlist 的 ID
	 * @param name 新的 local playlist 的名称
	 * @returns 如果成功，则为 local playlist 的 ID
	 */
	public async duplicatePlaylist(playlistId: number, name: string) {
		logger.info('playlist.copy.started', {
			'playlist.id': playlistId,
			'playlist.name': name,
		})

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)

				const playlist = await playlistSvc.getPlaylistById(playlistId)

				if (playlist.isErr()) {
					throw playlist.error
				}

				const playlistMetadata = playlist.value

				if (!playlistMetadata)
					throw createValidationError(`未找到播放列表：${playlistId}`)

				logger.debug('playlist.copy.source_loaded', {
					'playlist.id': playlistMetadata.id,
				})

				const localPlaylistResult = await playlistSvc.createPlaylist({
					title: name,
					description: playlistMetadata.description,
					coverUrl: playlistMetadata.coverUrl,
					authorId: null,
					type: 'local',
					remoteSyncId: null,
				})

				if (localPlaylistResult.isErr()) {
					throw localPlaylistResult.error
				}

				const localPlaylist = localPlaylistResult.value
				logger.debug('playlist.copy.target_created', {
					'playlist.id': localPlaylist.id,
				})
				logger.info('playlist.create.completed', {
					'playlist.local_playlist_id': localPlaylist.id,
				})

				const tracksMetadata = await playlistSvc.getPlaylistTracks(playlistId)

				if (tracksMetadata.isErr()) {
					throw tracksMetadata.error
				}

				const finalIds = tracksMetadata.value
					.filter((t) => {
						if (t.source === 'bilibili' && !t.bilibiliMetadata.videoIsValid)
							return false

						return true
					})
					.map((t) => t.id)

				logger.debug('playlist.copy.tracks_resolved')

				const replaceResult = await playlistSvc.replacePlaylistAllTracks(
					localPlaylist.id,
					finalIds,
				)

				if (replaceResult.isErr()) {
					throw replaceResult.error
				}

				logger.debug('playlist.copy.tracks_replaced')
				logger.info('playlist.copy.completed', {
					'playlist.source_playlist_id': playlistId,
					'playlist.target_playlist_id': localPlaylist.id,
					'playlist.track_count': finalIds.length,
				})

				return localPlaylist.id
			}),
			(e) =>
				createFacadeError('PlaylistDuplicateFailed', '复制播放列表失败', {
					cause: e,
				}),
		)
	}

	/**
	 * 创建动态合并歌单，读取时从源歌单实时展开并自动去重。
	 */
	public async mergePlaylists(sourcePlaylistIds: number[], title: string) {
		logger.info('playlist.merge.started', {
			'playlist.source_playlist_ids': sourcePlaylistIds,
			'playlist.title': title,
		})

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)

				const uniqueSourceIds = Array.from(new Set(sourcePlaylistIds))

				if (uniqueSourceIds.length < 2) {
					throw createValidationError(
						'动态合并歌单需要选择至少两个不同的源歌单',
					)
				}

				for (const playlistId of uniqueSourceIds) {
					const playlist = await playlistSvc.getPlaylistById(playlistId)

					if (playlist.isErr()) throw playlist.error

					if (!playlist.value) {
						throw createValidationError(`未找到播放列表：${playlistId}`)
					}

					if (playlist.value.type === 'dynamic') {
						throw createValidationError('动态合并歌单不能作为源歌单')
					}
				}

				const newPlaylistRes = await playlistSvc.createPlaylist({
					title,
					description: '动态合并歌单',
					type: 'dynamic',
					authorId: null,
					remoteSyncId: null,
				})

				if (newPlaylistRes.isErr()) throw newPlaylistRes.error
				const newPlaylist = newPlaylistRes.value

				await tx.insert(schema.dynamicPlaylistSources).values(
					uniqueSourceIds.map((sourcePlaylistId, position) => ({
						playlistId: newPlaylist.id,
						sourcePlaylistId,
						position,
					})),
				)

				logger.info('playlist.merge.completed', {
					'playlist.source_playlist_ids': uniqueSourceIds,
					'playlist.new_playlist_id': newPlaylist.id,
				})

				return newPlaylist.id
			}),
			(e) =>
				createFacadeError('PlaylistMergeFailed', '创建动态合并播放列表失败', {
					cause: e,
				}),
		)
	}

	/**
	 * 向已有动态合并歌单追加源歌单，已存在的源歌单会被忽略。
	 */
	public async addDynamicPlaylistSources(
		playlistId: number,
		sourcePlaylistIds: number[],
	) {
		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)
				const targetPlaylist = await playlistSvc.getPlaylistById(playlistId)

				if (targetPlaylist.isErr()) throw targetPlaylist.error

				if (!targetPlaylist.value) {
					throw createValidationError(`未找到播放列表：${playlistId}`)
				}

				if (targetPlaylist.value.type !== 'dynamic') {
					throw createValidationError('只有动态合并歌单可以添加源歌单')
				}

				const uniqueSourceIds = Array.from(new Set(sourcePlaylistIds)).filter(
					(sourcePlaylistId) => sourcePlaylistId !== playlistId,
				)

				if (uniqueSourceIds.length === 0) {
					throw createValidationError('请选择要添加的源歌单')
				}

				for (const sourcePlaylistId of uniqueSourceIds) {
					const playlist = await playlistSvc.getPlaylistById(sourcePlaylistId)

					if (playlist.isErr()) throw playlist.error

					if (!playlist.value) {
						throw createValidationError(`未找到播放列表：${sourcePlaylistId}`)
					}

					if (playlist.value.type === 'dynamic') {
						throw createValidationError('动态合并歌单不能作为源歌单')
					}
				}

				const existingSources = await tx
					.select({
						sourcePlaylistId: schema.dynamicPlaylistSources.sourcePlaylistId,
						position: schema.dynamicPlaylistSources.position,
					})
					.from(schema.dynamicPlaylistSources)
					.where(eq(schema.dynamicPlaylistSources.playlistId, playlistId))

				const existingSourceIds = new Set(
					existingSources.map((source) => source.sourcePlaylistId),
				)

				const newSourceIds = uniqueSourceIds.filter(
					(sourcePlaylistId) => !existingSourceIds.has(sourcePlaylistId),
				)

				if (newSourceIds.length === 0) return 0

				const nextPosition = existingSources.reduce(
					(maxPosition, source) => Math.max(maxPosition, source.position + 1),
					0,
				)

				await tx.insert(schema.dynamicPlaylistSources).values(
					newSourceIds.map((sourcePlaylistId, index) => ({
						playlistId,
						sourcePlaylistId,
						position: nextPosition + index,
					})),
				)

				logger.info('playlist.dynamic_sources_added', {
					'playlist.id': playlistId,
					'playlist.source_playlist_ids': newSourceIds,
				})

				return newSourceIds.length
			}),
			(e) =>
				createFacadeError(
					'PlaylistAddDynamicSourcesFailed',
					'添加动态合并歌单来源失败',
					{ cause: e },
				),
		)
	}

	/**
	 * 更新某个 Track 在本地播放列表中的归属。
	 * - 如需要会自动创建 Artist，并把其 id 关联到 Track。
	 * - 若 Track 不存在会自动创建。
	 * @returns 更新后的 Track 的 ID
	 */
	public async updateTrackLocalPlaylists(params: {
		toAddPlaylistIds: number[]
		toRemovePlaylistIds: number[]
		trackPayload: CreateTrackPayload
		artistPayload?: CreateArtistPayload | null
	}) {
		const {
			toAddPlaylistIds,
			toRemovePlaylistIds,
			trackPayload,
			artistPayload,
		} = params

		logger.info('playlist.track_update.started', {
			'playlist.to_add': toAddPlaylistIds.length,
			'playlist.to_remove': toRemovePlaylistIds.length,
			'playlist.source': trackPayload.source,
			'playlist.title': trackPayload.title,
		})

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)
				const trackSvc = this.trackService.withDB(tx)
				const artistSvc = this.artistService.withDB(tx)

				const targetPlaylists = new Map<
					number,
					typeof schema.playlists.$inferSelect
				>()

				// step0: 权限校验（所有目标歌单中，共享歌单仅 owner/editor 可写）
				const allTargetIds = [...toAddPlaylistIds, ...toRemovePlaylistIds]

				for (const pid of allTargetIds) {
					// oxlint-disable-next-line no-await-in-loop
					const res = await playlistSvc.getPlaylistById(pid)

					if (res.isErr()) throw res.error
					const pl = res.value

					if (!pl)
						throw createFacadeError(
							'PlaylistPermissionDenied',
							`未找到播放列表：${pid}`,
						)

					if (
						pl.shareId &&
						pl.shareRole !== 'owner' &&
						pl.shareRole !== 'editor'
					) {
						throw createFacadeError(
							'PlaylistPermissionDenied',
							'无权限修改此共享歌单',
						)
					}

					if (
						pl.shareId &&
						toAddPlaylistIds.includes(pid) &&
						trackPayload.playbackRange?.segmentId
					) {
						throw createValidationError('虚拟曲目只能添加到未共享的本地歌单')
					}

					if (pl.shareId && trackPayload.source === 'local') {
						throw createValidationError('本地文件无法添加到共享歌单')
					}

					targetPlaylists.set(pid, pl)
				}

				// step1: 解析/创建 Artist（如需要）
				let finalArtistId: number | undefined =
					trackPayload.artistId ?? undefined

				if (finalArtistId === undefined && artistPayload?.remoteId) {
					const artistIdRes = await artistSvc.findOrCreateArtist(artistPayload)

					if (artistIdRes.isErr()) throw artistIdRes.error
					finalArtistId = artistIdRes.value.id
				}

				logger.debug('playlist.track_update.artist_resolved', {
					'artist.id': finalArtistId,
				})

				// step2: 解析/创建 Track
				const trackRes = await trackSvc.findOrCreateTrack({
					...trackPayload,
					artistId: finalArtistId ?? undefined,
				})

				if (trackRes.isErr()) throw trackRes.error
				const trackId = trackRes.value.id
				logger.debug('playlist.track_update.track_resolved', {
					'track.id': trackId,
				})

				// step3: 执行增删
				for (const pid of toAddPlaylistIds) {
					// oxlint-disable-next-line no-await-in-loop
					const r = await playlistSvc.addManyTracksToLocalPlaylist(pid, [
						trackId,
					])

					if (r.isErr()) throw r.error

					const target = targetPlaylists.get(pid)

					if (
						target?.shareId &&
						(target.shareRole === 'owner' || target.shareRole === 'editor')
					) {
						await this.enqueueSync(tx, pid, 'add_tracks', {
							trackIds: [trackId],
						})
					}
				}

				for (const pid of toRemovePlaylistIds) {
					// oxlint-disable-next-line no-await-in-loop
					const r = await playlistSvc.batchRemoveTracksFromLocalPlaylist(pid, [
						trackId,
					])

					if (r.isErr()) throw r.error

					const target = targetPlaylists.get(pid)

					if (
						target?.shareId &&
						(target.shareRole === 'owner' || target.shareRole === 'editor') &&
						r.value.removedTrackIds.length > 0
					) {
						await this.enqueueSync(tx, pid, 'remove_tracks', {
							removedTrackIds: r.value.removedTrackIds,
						})
					}
				}

				logger.debug('playlist.track_update.links_updated', {
					'playlist.added': toAddPlaylistIds,
					'playlist.removed': toRemovePlaylistIds,
				})

				logger.debug('playlist.track_update.finished')
				logger.info('playlist.track_update.completed', {
					'track.id': trackId,
					'playlist.added': toAddPlaylistIds.length,
					'playlist.removed': toRemovePlaylistIds.length,
				})

				return trackId
			}),
			(e) =>
				createFacadeError(
					'UpdateTrackLocalPlaylistsFailed',
					'更新 Track 在本地播放列表失败',
					{ cause: e },
				),
		).map((res) => {
			playlistSyncWorker.triggerSync()

			return res
		})
	}

	/**
	 * 批量添加 tracks 到本地播放列表。
	 * 若歌单参与共享（owner/editor），在同一事务内将操作写入 playlistSyncQueue。
	 * @param playlistId
	 * @param payloads 本地曲目沿用已入库的标识，远端曲目批量入库
	 */
	public async batchAddTracksToLocalPlaylist(
		playlistId: number,
		payloads: { track: CreateTrackPayload; artist: CreateArtistPayload }[],
	) {
		logger.info('playlist.batch_add.started', {
			'playlist.id': playlistId,
			'playlist.count': payloads.length,
		})

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)
				const trackSvc = this.trackService.withDB(tx)
				const artistSvc = this.artistService.withDB(tx)

				// step0: 权限校验（共享歌单仅 owner/editor 可写）
				const playlistRes = await playlistSvc.getPlaylistById(playlistId)

				if (playlistRes.isErr()) throw playlistRes.error
				const playlist = playlistRes.value

				if (!playlist)
					throw createFacadeError(
						'PlaylistPermissionDenied',
						`未找到播放列表：${playlistId}`,
					)
				const { shareId, shareRole } = playlist

				if (shareId && shareRole !== 'owner' && shareRole !== 'editor') {
					throw createFacadeError(
						'PlaylistPermissionDenied',
						'无权限修改此共享歌单',
					)
				}

				if (
					shareId &&
					payloads.some(({ track }) => track.playbackRange?.segmentId)
				) {
					throw createValidationError('虚拟曲目只能添加到未共享的本地歌单')
				}

				if (shareId && payloads.some(({ track }) => track.source === 'local')) {
					throw createValidationError('本地文件无法添加到共享歌单')
				}

				const artistResult = await artistSvc.findOrCreateManyRemoteArtists(
					payloads.flatMap(({ artist }) => (artist?.remoteId ? [artist] : [])),
				)

				if (artistResult.isErr()) throw artistResult.error
				const artistMap = artistResult.value

				const tracks = payloads.map(({ track, artist }) => ({
					...track,
					artistId: artist?.remoteId
						? artistMap.get(artist.remoteId)?.id
						: track.artistId,
				}))

				const ids = new Map<string, number>()

				for (const source of ['bilibili', 'local'] as const) {
					const group = tracks.filter((track) => track.source === source)

					if (!group.length) continue
					// oxlint-disable-next-line no-await-in-loop
					const result = await trackSvc.findOrCreateManyTracks(group, source)

					if (result.isErr()) throw result.error

					for (const [key, id] of result.value) ids.set(key, id)
				}

				const trackIds = [
					...new Set(
						tracks.map((track) => {
							const key = generateUniqueTrackKey(track)

							if (key.isErr()) throw key.error

							return ids.get(key.value)!
						}),
					),
				]

				logger.debug('playlist.batch_add.tracks_created')

				const addResult = await playlistSvc.addManyTracksToLocalPlaylist(
					playlistId,
					trackIds,
				)

				if (addResult.isErr()) throw addResult.error
				logger.debug('playlist.batch_add.links_created')

				// 若为共享歌单（owner/editor），在同一事务内入队
				if (shareId && (shareRole === 'owner' || shareRole === 'editor')) {
					await this.enqueueSync(tx, playlistId, 'add_tracks', { trackIds })
				}

				logger.info('playlist.batch_add.completed', {
					'playlist.id': playlistId,
					'playlist.added': trackIds.length,
				})

				return trackIds
			}),
			(e) =>
				createFacadeError(
					'BatchAddTracksToLocalPlaylistFailed',
					'批量添加 tracks 到本地播放列表失败',
					{ cause: e },
				),
		).map((res) => {
			playlistSyncWorker.triggerSync()

			return res
		})
	}

	/**
	 * 将播放队列保存为新的播放列表
	 * @param name 播放列表名称
	 * @param uniqueKeys 队列中的 track uniqueKeys
	 */
	public async saveQueueAsPlaylist(name: string, uniqueKeys: string[]) {
		logger.info('playlist.queue_save.started', {
			'playlist.name': name,
			'playlist.track_count': uniqueKeys.length,
		})

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)
				const trackSvc = this.trackService.withDB(tx)

				// 1. 创建播放列表
				const playlistRes = await playlistSvc.createPlaylist({
					title: name,
					type: 'local',
					authorId: null,
					remoteSyncId: null,
				})

				if (playlistRes.isErr()) throw playlistRes.error
				const playlist = playlistRes.value

				// 2. 验证所有 tracks 在本地存在，并获取 ID
				const distinctKeys = Array.from(new Set(uniqueKeys))

				const findRes = await trackSvc.findTrackIdsByUniqueKeys(distinctKeys)

				if (findRes.isErr()) throw findRes.error
				const foundMap = findRes.value

				const trackIds: number[] = []

				for (const key of distinctKeys) {
					const id = foundMap.get(key)

					if (id === undefined) {
						// 理论上不应该发生，因为进入播放队列的歌曲必须在本地 DB 有记录
						logger.error('playlist.queue_save.track_missing', {
							'track.unique_key': key,
						})
						throw createFacadeError(
							'PlaylistCreateFailed',
							`无法保存队列，发现未入库的歌曲 (ID: ${key})，请向开发者反馈`,
						)
					}

					trackIds.push(id)
				}

				// 3. 批量添加到播放列表
				if (trackIds.length > 0) {
					const addRes = await playlistSvc.addManyTracksToLocalPlaylist(
						playlist.id,
						trackIds,
					)

					if (addRes.isErr()) throw addRes.error
				}

				return playlist.id
			}),
			(e) =>
				createFacadeError('PlaylistCreateFailed', '保存队列为播放列表失败', {
					cause: e,
				}),
		)
	}

	/**
	 * 从本地播放列表批量移除曲目。
	 * 若歌单参与共享（owner/editor），在同一事务内将操作写入 playlistSyncQueue。
	 */
	public async removeTracksFromPlaylist(
		playlistId: number,
		trackIds: number[],
	) {
		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)

				// 权限校验（共享歌单仅 owner/editor 可写）
				const playlistRes = await playlistSvc.getPlaylistById(playlistId)

				if (playlistRes.isErr()) throw playlistRes.error
				const playlist = playlistRes.value

				if (!playlist)
					throw createFacadeError(
						'PlaylistPermissionDenied',
						`未找到播放列表：${playlistId}`,
					)
				const { shareId, shareRole } = playlist

				if (shareId && shareRole !== 'owner' && shareRole !== 'editor') {
					throw createFacadeError(
						'PlaylistPermissionDenied',
						'无权限修改此共享歌单',
					)
				}

				const result = await playlistSvc.batchRemoveTracksFromLocalPlaylist(
					playlistId,
					trackIds,
				)

				if (result.isErr()) throw result.error

				// 若为共享歌单（owner/editor），在同一事务内入队
				if (shareId && (shareRole === 'owner' || shareRole === 'editor')) {
					await this.enqueueSync(tx, playlistId, 'remove_tracks', {
						removedTrackIds: result.value.removedTrackIds,
					})
				}

				return result.value
			}),
			(e) =>
				createFacadeError(
					'RemoveTracksFromPlaylistFailed',
					'从播放列表移除曲目失败',
					{ cause: e },
				),
		).map((res) => {
			playlistSyncWorker.triggerSync()

			return res
		})
	}

	/**
	 * 调整本地播放列表中单曲的位置。
	 * 若歌单参与共享（owner/editor），在同一事务内将操作写入 playlistSyncQueue。
	 */
	public async reorderLocalPlaylistTrack(
		playlistId: number,
		payload: ReorderLocalPlaylistTrackPayload,
	) {
		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)

				// 权限校验（共享歌单仅 owner/editor 可写）
				const playlistRes = await playlistSvc.getPlaylistById(playlistId)

				if (playlistRes.isErr()) throw playlistRes.error
				const playlist = playlistRes.value

				if (!playlist)
					throw createFacadeError(
						'PlaylistPermissionDenied',
						`未找到播放列表：${playlistId}`,
					)
				const { shareId, shareRole } = playlist

				if (shareId && shareRole !== 'owner' && shareRole !== 'editor') {
					throw createFacadeError(
						'PlaylistPermissionDenied',
						'无权限修改此共享歌单',
					)
				}

				const result = await playlistSvc.reorderSingleLocalPlaylistTrack(
					playlistId,
					payload,
				)

				if (result.isErr()) throw result.error

				// 若为共享歌单（owner/editor），在同一事务内入队
				if (shareId && (shareRole === 'owner' || shareRole === 'editor')) {
					await this.enqueueSync(tx, playlistId, 'reorder_track', {
						trackId: payload.trackId,
						prevSortKey: payload.prevSortKey,
						nextSortKey: payload.nextSortKey,
					})
				}

				return result.value
			}),
			(e) =>
				createFacadeError(
					'ReorderPlaylistTrackFailed',
					'调整播放列表曲目顺序失败',
					{ cause: e },
				),
		).map((res) => {
			playlistSyncWorker.triggerSync()

			return res
		})
	}

	/**
	 * 更新播放列表元数据（标题/描述/封面）。
	 * 若歌单参与共享（owner/editor），在同一事务内将操作写入 playlistSyncQueue。
	 */
	public async updatePlaylistMetadata(
		playlistId: number,
		payload: UpdatePlaylistPayload,
	) {
		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withDB(tx)

				// 权限校验（共享歌单仅 owner/editor 可写）
				const playlistRes = await playlistSvc.getPlaylistById(playlistId)

				if (playlistRes.isErr()) throw playlistRes.error
				const playlist = playlistRes.value

				if (!playlist)
					throw createFacadeError(
						'PlaylistPermissionDenied',
						`未找到播放列表：${playlistId}`,
					)
				const { shareId, shareRole } = playlist

				if (shareId && shareRole !== 'owner' && shareRole !== 'editor') {
					throw createFacadeError(
						'PlaylistPermissionDenied',
						'无权限修改此共享歌单',
					)
				}

				const nextTitle = payload.title ?? playlist.title

				const nextDescription =
					payload.description ?? playlist.description ?? null

				const nextCoverUrl = payload.coverUrl ?? playlist.coverUrl ?? null

				const result = await playlistSvc.updatePlaylistMetadata(
					playlistId,
					payload,
				)

				if (result.isErr()) throw result.error

				// 若为共享歌单（owner/editor），在同一事务内入队
				if (shareId && (shareRole === 'owner' || shareRole === 'editor')) {
					await this.enqueueSync(tx, playlistId, 'update_metadata', {
						title: nextTitle,
						description: nextDescription,
						coverUrl: nextCoverUrl,
					})
				}

				return result.value
			}),
			(e) =>
				createFacadeError(
					'UpdatePlaylistMetadataFailed',
					'更新播放列表元数据失败',
					{ cause: e },
				),
		).map((res) => {
			playlistSyncWorker.triggerSync()

			return res
		})
	}

	/**
	 * 删除播放列表，按 shareRole 路由到不同的删除策略：
	 * - local（无 shareId）：直接删除本地数据
	 * - subscriber：服务端解除成员关系 + 删除本地副本
	 * - editor：服务端解除成员关系 + 清空 shareId/shareRole（保留本地数据转为普通 local 歌单）
	 * - owner：服务端软删除共享歌单 + 删除本地副本
	 */
	public async deletePlaylist(playlistId: number) {
		const playlistRes = await this.playlistService.getPlaylistById(playlistId)

		if (playlistRes.isErr()) {
			return errAsync(
				createFacadeError('PlaylistDeleteFailed', '读取播放列表失败', {
					cause: playlistRes.error,
				}),
			)
		}

		const playlist = playlistRes.value

		if (!playlist) {
			return errAsync(
				createFacadeError(
					'PlaylistDeleteFailed',
					`未找到播放列表：${playlistId}`,
				),
			)
		}

		const { shareId, shareRole } = playlist

		// local 直接删除本地，无需鉴权或网络请求
		if (!shareId) {
			return this.playlistService
				.deletePlaylist(playlistId)
				.map(() => undefined)
				.mapErr((e) =>
					createFacadeError('PlaylistDeleteFailed', '删除播放列表失败', {
						cause: e,
					}),
				)
		}

		return ResultAsync.fromPromise(
			(async () => {
				if (shareRole === 'owner') {
					// owner：服务端软删除，然后删除本地副本
					const resp = await this.bbplayerApi.playlists[':id'].$delete({
						param: { id: shareId },
					})

					if (!resp.ok && resp.status !== 404 && resp.status !== 403) {
						const body = await resp.json().catch(() => ({}))
						throw createFacadeError(
							'PlaylistDeleteFailed',
							`删除共享歌单失败（${resp.status}）`,
							{ cause: body },
						)
					}

					if (resp.status === 404 || resp.status === 403) {
						logger.warning('playlist.remote_delete.skipped', {
							'playlist.id': playlistId,
							'playlist.share_id': shareId,
						})
					}

					const deleteRes =
						await this.playlistService.deletePlaylist(playlistId)

					if (deleteRes.isErr()) throw deleteRes.error
				} else if (shareRole === 'subscriber' || shareRole === 'editor') {
					// subscriber/editor：服务端解除成员关系
					const resp = await this.bbplayerApi.playlists[
						':id'
					].members.me.$delete({
						param: { id: shareId },
					})

					if (!resp.ok && resp.status !== 404 && resp.status !== 403) {
						const body = await resp.json().catch(() => ({}))
						throw createFacadeError(
							'PlaylistDeleteFailed',
							`解除共享歌单关联失败（${resp.status}）`,
							{ cause: body },
						)
					}

					if (resp.status === 404 || resp.status === 403) {
						logger.warning('playlist.remote_disconnect.continued', {
							'playlist.id': playlistId,
							'playlist.share_id': shareId,
						})
					}

					await this.db.transaction(async (tx) => {
						const txPlaylist = this.playlistService.withDB(tx)

						if (shareRole === 'subscriber') {
							// subscriber：删除本地副本
							const r = await txPlaylist.deletePlaylist(playlistId)

							if (r.isErr()) throw r.error
						} else {
							// editor：保留本地数据，仅断开共享连接
							const r = await txPlaylist.updatePlaylistMetadata(playlistId, {
								shareId: null,
								shareRole: null,
								lastShareSyncAt: null,
							})

							if (r.isErr()) throw r.error
						}
					})
				}
			})(),
			(e) =>
				createFacadeError('PlaylistDeleteFailed', '删除播放列表失败', {
					cause: e,
				}),
		)
	}

	/**
	 * 向 playlist_sync_queue 写入一条待同步记录（在调用方的事务内执行）。
	 * operationAt 记录用户真正执行操作的时间（LWW 基准）。
	 */
	private async enqueueSync(
		db: DatabaseConnection,
		playlistId: number,
		operation: (typeof schema.playlistSyncQueue.$inferInsert)['operation'],
		payload: Record<string, unknown>,
	): Promise<void> {
		await db.insert(schema.playlistSyncQueue).values({
			playlistId,
			operation,
			payload: JSON.stringify(payload),
			operationAt: new Date(Date.now()),
		})
	}
}

export const playlistFacade = new PlaylistFacade(
	trackServiceInstance,
	playlistServiceInstance,
	artistServiceInstance,
	defaultDb,
	bbplayerApiInstance,
)
