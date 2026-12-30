import { fetch as fetchNetInfo } from '@react-native-community/netinfo'
import { err, errAsync, okAsync, Result, ResultAsync } from 'neverthrow'

import type { bilibiliApi as BilibiliApiService } from '@/lib/api/bilibili/api'
import { av2bv, bv2av } from '@/lib/api/bilibili/utils'
import type { AppDatabase } from '@/lib/db/db'
import { DatabaseError, ServiceError } from '@/lib/errors'
import type { FacadeError } from '@/lib/errors/facade'
import {
	createFacadeError,
	createSyncTaskAlreadyRunningError,
} from '@/lib/errors/facade'
import { createValidationError } from '@/lib/errors/service'
import { BilibiliApiError } from '@/lib/errors/thirdparty/bilibili'
import type { ArtistService } from '@/lib/services/artistService'
import type { PlaylistService } from '@/lib/services/playlistService'
import type { TrackService } from '@/lib/services/trackService'
import { type TraceParent, traceOperationResult } from '@/lib/tracing'
import type {
	BilibiliCollectionAllContents,
	BilibiliUserInfo,
} from '@/types/apis/bilibili'
import type { BilibiliTrack, Playlist, Track } from '@/types/core/media'
import log from '@/utils/log'
import { isActuallyOffline, isNetworkError } from '@/utils/network'
import toast from '@/utils/toast'

import {
	type BatchSyncProgress,
	type BatchSyncReport,
	type BatchSyncTarget,
	runBatchSync,
} from './batch'
import { isRateLimitCode, isUnreachable } from './failures'
import { runFavoriteSync } from './favorite'
import type { PlaylistSyncProgress } from './types'

let logger = log.extend('Facade')

export class SyncBilibiliPlaylistFacade {
	private syncingIds = new Set<string>()
	constructor(
		private readonly trackService: TrackService,
		private readonly bilibiliApi: typeof BilibiliApiService,
		private readonly playlistService: PlaylistService,
		private readonly artistService: ArtistService,
		private readonly db: AppDatabase,
	) {}

	/**
	 * 从 Bilibili API 获取视频信息，并创建一个新的音轨。
	 * @param bvid
	 * @param cid 基于 cid 是否存在判断 isMultiPage 的值
	 * @returns
	 */
	public addTrackFromBilibiliApi(
		bvid: string,
		cid?: number,
	): ResultAsync<Track, BilibiliApiError | DatabaseError | ServiceError> {
		logger.info('bilibili.track_add.started', {
			'bilibili.bvid': bvid,
			'bilibili.cid': cid,
		})
		const apiData = this.bilibiliApi.getVideoDetails({ bvid })

		return apiData.andThen((data) => {
			const trackPayload = {
				title: data.title,
				source: 'bilibili' as const,
				bilibiliMetadata: {
					bvid,
					cid: cid,
					isMultiPage: cid !== undefined,
					videoIsValid: true,
				},
				coverUrl: data.pic,
				duration: data.duration,
				artist: {
					id: data.owner.mid,
					name: data.owner.name,
					source: 'bilibili' as const,
				},
			}

			return this.trackService
				.findOrCreateTrack(trackPayload)
				.andTee((track) => {
					logger.info('bilibili.track_add.completed', {
						'track.id': track.id,
						'bilibili.title': track.title,
						'bilibili.source': track.source,
					})
				})
		})
	}

	/**
	 * 将单一 track 录入到本地数据库
	 * @param track Track 对象
	 */
	public addTrackToLocal(track: Track) {
		if (track.playbackRange?.segmentId || track.source === 'local') {
			if (track.artist?.remoteId?.trim()) {
				return this.artistService
					.findOrCreateArtist({
						name: track.artist.name,
						source: track.artist.source,
						remoteId: track.artist.remoteId,
					})
					.andThen((artist) =>
						this.trackService.findOrCreateTrack({
							...track,
							artistId: artist.id,
						}),
					)
			}

			const name = track.artist?.name.trim()

			if (track.playbackRange?.segmentId && name) {
				return ResultAsync.fromPromise(
					this.artistService.localArtistIds([name]),
					(cause) => new DatabaseError('查找或创建片段歌手失败', { cause }),
				).andThen((ids) => {
					const artistId = ids.get(name)

					if (artistId == null)
						return errAsync(new DatabaseError('未找到片段歌手'))

					return this.trackService.findOrCreateTrack({ ...track, artistId })
				})
			}

			return this.trackService.findOrCreateTrack(track)
		}

		// 共享歌单可能只提供歌手名。优先复用本地关联，缺失时只补 UP 主信息。
		if (track.source === 'bilibili' && !track.artist?.remoteId?.trim()) {
			return this.trackService
				.getTrackByBilibiliMetadata(track.bilibiliMetadata)
				.orElse((error) => {
					if (error instanceof ServiceError && error.type === 'TrackNotFound') {
						return okAsync(null)
					}

					return errAsync(error)
				})
				.andThen((existing) => {
					if (existing?.artist) return okAsync(existing)

					return this.bilibiliApi
						.getVideoDetails({ bvid: track.bilibiliMetadata.bvid })
						.andThen(({ owner }) => {
							if (!owner?.mid || !owner.name) {
								return errAsync(createValidationError('视频缺少 UP 主信息'))
							}

							return this.artistService.findOrCreateArtist({
								source: 'bilibili',
								remoteId: String(owner.mid),
								name: owner.name,
								avatarUrl: owner.face,
							})
						})
						.andThen((artist) =>
							this.trackService.findOrCreateTrack({
								...track,
								artistId: artist.id,
							}),
						)
				})
		}

		if (!track.artist) return errAsync(createValidationError('artist 不存在'))

		return this.artistService
			.findOrCreateArtist({
				name: track.artist.name,
				source: track.artist.source,
				remoteId: track.artist.remoteId,
				avatarUrl: track.artist.avatarUrl,
				signature: track.artist.signature,
			})
			.andThen((artist) => {
				return this.trackService.findOrCreateTrack({
					...track,
					artistId: artist.id,
				})
			})
	}

	public addUploaderTracksToLocal(
		uploader: BilibiliUserInfo,
		tracks: BilibiliTrack[],
	) {
		return this.db.transaction(async (tx) => {
			const artist = await this.artistService.withDB(tx).findOrCreateArtist({
				source: 'bilibili',
				remoteId: String(uploader.mid),
				name: uploader.name,
				avatarUrl: uploader.face,
			})

			if (artist.isErr()) throw artist.error

			const result = await this.trackService.withDB(tx).findOrCreateManyTracks(
				tracks.map((track) => ({ ...track, artistId: artist.value.id })),
				'bilibili',
			)

			if (result.isErr()) throw result.error
		})
	}

	/** 合集单次读取，系列逐页读取，两者只共享入库事务。 */
	public syncCollection(
		collectionId: number,
		parent?: TraceParent,
	): ResultAsync<number, BilibiliApiError | FacadeError> {
		const syncKey = `collection::${collectionId}`

		if (this.syncingIds.has(syncKey)) {
			return errAsync(createSyncTaskAlreadyRunningError())
		}

		this.syncingIds.add(syncKey)

		try {
			return traceOperationResult(
				{ name: 'sync.bilibili_collection', op: 'task' },
				(span) =>
					this.bilibiliApi
						.withTrace(span)
						.getCollectionAllContents({ collectionId })
						.andThen((contents) =>
							this.saveRemoteMediaList(
								contents,
								collectionId,
								'collection',
								span,
							),
						),
				parent,
			)
				.andTee(() => {
					this.syncingIds.delete(syncKey)
				})
				.orTee(() => {
					this.syncingIds.delete(syncKey)
				})
		} catch (error) {
			this.syncingIds.delete(syncKey)
			throw error
		}
	}

	public syncSeries(
		seriesId: number,
		onProgress?: (progress: PlaylistSyncProgress) => void,
		parent?: TraceParent,
	): ResultAsync<number, BilibiliApiError | FacadeError> {
		const syncKey = `series::${seriesId}`

		if (this.syncingIds.has(syncKey)) {
			return errAsync(createSyncTaskAlreadyRunningError())
		}

		this.syncingIds.add(syncKey)
		onProgress?.({ stage: 'fetching_metadata', message: '正在获取系列信息...' })

		try {
			return traceOperationResult(
				{ name: 'sync.bilibili_series', op: 'task' },
				(span) =>
					this.bilibiliApi
						.withTrace(span)
						.getSeriesAllContents({
							seriesId,
							onPage: (loaded, total) =>
								onProgress?.({
									stage: 'fetching_details',
									message: `已获取 ${loaded}/${total} 首`,
									current: loaded,
									total,
								}),
						})
						.andThen((contents) => {
							onProgress?.({
								stage: 'saving',
								message: '正在保存系列到本地...',
							})

							return this.saveRemoteMediaList(
								contents,
								seriesId,
								'series',
								span,
							)
						}),
				parent,
			)
				.andTee(() => {
					this.syncingIds.delete(syncKey)
				})
				.orTee(() => {
					this.syncingIds.delete(syncKey)
				})
		} catch (error) {
			this.syncingIds.delete(syncKey)
			throw error
		}
	}

	private saveRemoteMediaList(
		contents: BilibiliCollectionAllContents,
		remoteId: number,
		type: 'collection' | 'series',
		trace: TraceParent,
	): ResultAsync<number, FacadeError> {
		logger.info('bilibili.playlist.fetched', {
			'bilibili.title': contents.info.title,
			'bilibili.total': contents.medias?.length ?? 0,
		})
		const medias = contents.medias ?? []
		trace?.setAttribute('sync.remote_track_count', medias.length)

		if (medias.length === 0) {
			return errAsync(
				createFacadeError(
					type === 'series' ? 'SyncSeriesFailed' : 'SyncCollectionFailed',
					`同步${type === 'series' ? '系列' : '合集'}失败，该列表中没有任何 track`,
				),
			)
		}

		return ResultAsync.fromPromise(
			this.db.transaction(async (tx) => {
				const playlistSvc = this.playlistService.withTrace(trace).withDB(tx)
				const trackSvc = this.trackService.withTrace(trace).withDB(tx)
				const artistSvc = this.artistService.withTrace(trace).withDB(tx)

				const playlistArtistId = await artistSvc.findOrCreateArtist({
					name: contents.info.upper.name,
					source: 'bilibili',
					remoteId: String(contents.info.upper.mid),
				})

				if (playlistArtistId.isErr()) throw playlistArtistId.error

				const playlistRes = await playlistSvc.findOrCreateRemotePlaylist({
					title: contents.info.title,
					description: contents.info.intro,
					coverUrl: contents.info.cover,
					type,
					remoteSyncId: remoteId,
					authorId: playlistArtistId.value.id,
				})

				if (playlistRes.isErr()) throw playlistRes.error
				logger.debug('bilibili.playlist.created', {
					'bilibili.id': playlistRes.value.id,
				})

				const uniqueArtists = new Map<number, { name: string }>()

				for (const media of medias) {
					if (!uniqueArtists.has(media.upper.mid)) {
						uniqueArtists.set(media.upper.mid, {
							name: media.upper.name,
						})
					}
				}

				const artistRes = await artistSvc.findOrCreateManyRemoteArtists(
					Array.from(uniqueArtists, ([artistRemoteId, artistInfo]) => ({
						name: artistInfo.name,
						source: 'bilibili',
						remoteId: String(artistRemoteId),
						avatarUrl: undefined,
					})),
				)

				if (artistRes.isErr()) throw artistRes.error
				const localArtistIdMap = artistRes.value
				logger.debug('bilibili.playlist.artists_created', {
					'bilibili.unique_count': uniqueArtists.size,
				})

				const tracksCreateResult = await trackSvc.findOrCreateManyTracks(
					medias.map((v) => ({
						title: v.title,
						source: 'bilibili',
						bilibiliMetadata: {
							bvid: v.bvid,
							isMultiPage: false,
							cid: undefined,
							videoIsValid: true,
						},
						coverUrl: v.cover,
						duration: v.duration,
						artistId: localArtistIdMap.get(String(v.upper.mid))?.id,
					})),
					'bilibili',
				)

				if (tracksCreateResult.isErr()) throw tracksCreateResult.error
				const trackIds = Array.from(tracksCreateResult.value.values())
				logger.debug('bilibili.playlist.tracks_created', {
					'bilibili.total': trackIds.length,
				})

				// 我们不需要去更新 lastSyncedAt 字段，因为在 replacePlaylistAllTracks 中会更新
				const replaceResult = await playlistSvc.replacePlaylistAllTracks(
					playlistRes.value.id,
					trackIds,
				)

				if (replaceResult.isErr()) {
					throw replaceResult.error
				}

				logger.debug('bilibili.playlist.tracks_replaced')
				logger.info('bilibili.playlist.synced', {
					'bilibili.remote_id': contents.info.id,
					'playlist.id': playlistRes.value.id,
				})

				return playlistRes.value.id
			}),
			(e) =>
				createFacadeError(
					type === 'series' ? 'SyncSeriesFailed' : 'SyncCollectionFailed',
					`同步${type === 'series' ? '系列' : '合集'}失败`,
					{
						cause: e,
					},
				),
		)
	}

	/**
	 * 同步多集视频
	 * @param bvid
	 */
	public syncMultiPageVideo(
		bvid: string,
		parent?: TraceParent,
	): ResultAsync<number, BilibiliApiError | FacadeError> {
		const syncKey = `multiPage::${bvid}`

		if (this.syncingIds.has(syncKey)) {
			logger.info('bilibili.multi_page.sync_skipped', {
				'bilibili.type': 'multi_page',
				'bilibili.bvid': bvid,
			})

			return errAsync(createSyncTaskAlreadyRunningError())
		}

		this.syncingIds.add(syncKey)

		try {
			logger = log.extend('[Facade/SyncMultiPageVideo: ' + bvid + ']')
			logger.info('bilibili.multi_page.sync_started', { 'bilibili.bvid': bvid })

			// 锁要等异步任务结束才释放，不能放在同步的 finally 里
			return traceOperationResult(
				{ name: 'sync.bilibili_multi_page', op: 'task' },
				(span) => this.syncMultiPageVideoImpl(bvid, span),
				parent,
			)
				.andTee(() => {
					this.syncingIds.delete(syncKey)
				})
				.orTee(() => {
					this.syncingIds.delete(syncKey)
				})
		} catch (error) {
			this.syncingIds.delete(syncKey)
			throw error
		}
	}

	private syncMultiPageVideoImpl(
		bvid: string,
		span: TraceParent,
	): ResultAsync<number, BilibiliApiError | FacadeError> {
		return this.bilibiliApi
			.withTrace(span)
			.getVideoDetails({ bvid })
			.andTee(() => logger.debug('bilibili.multi_page.fetched'))
			.andThen((data) => {
				span?.setAttribute('sync.remote_track_count', data.pages.length)
				logger.info('bilibili.multi_page.details_loaded', {
					'bilibili.title': data.title,
					'bilibili.pages': data.pages.length,
				})

				return ResultAsync.fromPromise(
					this.db.transaction(async (tx) => {
						const playlistSvc = this.playlistService.withTrace(span).withDB(tx)

						const trackSvc = this.trackService.withTrace(span).withDB(tx)
						const artistSvc = this.artistService.withTrace(span).withDB(tx)

						const playlistAuthor = await artistSvc.findOrCreateArtist({
							name: data.owner.name,
							source: 'bilibili',
							remoteId: String(data.owner.mid),
							avatarUrl: data.owner.face,
						})

						if (playlistAuthor.isErr()) throw playlistAuthor.error

						const playlistRes = await playlistSvc.findOrCreateRemotePlaylist({
							title: data.title,
							description: data.desc,
							coverUrl: data.pic,
							type: 'multi_page',
							remoteSyncId: bv2av(bvid),
							authorId: playlistAuthor.value.id,
						})

						if (playlistRes.isErr()) throw playlistRes.error
						logger.debug('bilibili.multi_page.playlist_created', {
							'bilibili.id': playlistRes.value.id,
						})

						const trackCreateResult = await trackSvc.findOrCreateManyTracks(
							data.pages.map((page) => ({
								title: page.part,
								source: 'bilibili',
								bilibiliMetadata: {
									bvid: bvid,
									isMultiPage: true,
									cid: page.cid,
									videoIsValid: true,
									mainTrackTitle: data.title,
								},
								coverUrl: data.pic,
								duration: page.duration,
								artistId: playlistAuthor.value.id,
							})),
							'bilibili',
						)

						if (trackCreateResult.isErr()) throw trackCreateResult.error
						const trackIds = Array.from(trackCreateResult.value.values())
						logger.debug('bilibili.multi_page.tracks_created', {
							'bilibili.total': trackIds.length,
						})

						// 我们不需要去更新 lastSyncedAt 字段，因为在 replacePlaylistAllTracks 中会更新
						const replaceResult = await playlistSvc.replacePlaylistAllTracks(
							playlistRes.value.id,
							trackIds,
						)

						if (replaceResult.isErr()) {
							throw replaceResult.error
						}

						logger.debug('bilibili.multi_page.tracks_replaced')
						logger.info('bilibili.multi_page.synced', {
							'bilibili.remote_id': bv2av(bvid),
							'playlist.id': playlistRes.value.id,
						})

						return playlistRes.value.id
					}),
					(e) =>
						createFacadeError('SyncMultiPageFailed', '同步多集视频失败', {
							cause: e,
						}),
				)
			})
	}

	/**
	 * 同步收藏夹内容，会对要同步的内容做基础的 diff 处理。
	 * 具体流程拆分为阶段函数，见 ./favorite。
	 * @param favoriteId 收藏夹 ID
	 * @param expandMultiPage 是否展开分 P 视频
	 * @returns Result 成功时为 playlist ID，undefined 表示远端收藏夹为空，并且本地之前也没有创建过（这种情况前端不应该显示同步按钮）
	 */
	public async syncFavorite(
		favoriteId: number,
		onProgress?: (progress: PlaylistSyncProgress) => void,
		expandMultiPage = false,
		parent?: TraceParent,
	): Promise<Result<number | undefined, FacadeError | BilibiliApiError>> {
		const syncKey = `favorite::${favoriteId}`

		if (this.syncingIds.has(syncKey)) {
			return err(createSyncTaskAlreadyRunningError())
		}

		const scopedLogger = log.extend('[Facade/SyncFavorite: ' + favoriteId + ']')

		try {
			this.syncingIds.add(syncKey)
			onProgress?.({
				message: '初始化同步任务...',
				stage: 'initializing',
			})
			scopedLogger.info('bilibili.favorite.sync_started', {
				'bilibili.favorite_id': favoriteId,
			})
			scopedLogger.debug('bilibili.favorite.sync_requested', {
				'bilibili.favorite_id': favoriteId,
			})

			return await traceOperationResult(
				{
					name: 'sync.bilibili_favorite',
					op: 'task',
					attributes: { 'sync.expand_multi_page': expandMultiPage },
				},
				(span) =>
					new ResultAsync(
						runFavoriteSync(
							{
								api: this.bilibiliApi,
								playlistService: this.playlistService,
								trackService: this.trackService,
								artistService: this.artistService,
								db: this.db,
								logger: scopedLogger,
								onProgress,
								onHiddenVideos: (bvids) => {
									const tip = `Bilibili 隐藏了被 up 设置为仅自己可见的稿件，却没有更新索引，所以你会看到同步到的歌曲数量少于收藏夹实际显示的数量，具体隐藏稿件：${bvids.join(',')}`
									scopedLogger.warning('bilibili.favorite.sync_unavailable', {
										'bilibili.reason': tip,
									})
									toast.info(tip)
								},
							},
							favoriteId,
							expandMultiPage,
							span,
						),
					),
				parent,
			)
		} finally {
			this.syncingIds.delete(syncKey)
		}
	}

	/**
	 * 根据传入的同步 ID 和类型同步播放列表
	 * @param remoteSyncId 远程同步 ID
	 * @param type 播放列表类型
	 * @param expandMultiPage 是否展开分 P 视频
	 * @returns
	 */
	public sync(
		remoteSyncId: number,
		type: Playlist['type'],
		onProgress?: (progress: PlaylistSyncProgress) => void,
		expandMultiPage = false,
		parent?: TraceParent,
	) {
		switch (type) {
			case 'favorite': {
				return this.syncFavorite(
					remoteSyncId,
					onProgress,
					expandMultiPage,
					parent,
				)
			}

			case 'collection': {
				return this.syncCollection(remoteSyncId, parent)
			}

			case 'series': {
				return this.syncSeries(remoteSyncId, onProgress, parent)
			}

			case 'multi_page': {
				return this.syncMultiPageVideo(av2bv(remoteSyncId), parent)
			}

			case 'local': {
				return okAsync(undefined)
			}

			case 'dynamic': {
				return okAsync(undefined)
			}
		}
	}

	/**
	 * 按传入的顺序依次同步多个歌单，规则见 {@link runBatchSync}。
	 * 单个歌单成功或失败都不弹提示，由调用方根据返回值统一展示。
	 */
	public async syncMany(
		targets: readonly BatchSyncTarget[],
		{
			expandMultiPage,
			signal,
			onProgress,
			parent,
		}: {
			expandMultiPage: boolean
			signal: AbortSignal
			onProgress?: (progress: BatchSyncProgress) => void
			parent?: TraceParent
		},
	): Promise<BatchSyncReport> {
		const batchLogger = log.extend('[Facade/SyncMany]')

		const report = await runBatchSync({
			targets,
			signal,
			sync: async (target, index) => {
				const reportProgress = (detail: PlaylistSyncProgress | null) =>
					onProgress?.({ target, index, total: targets.length, detail })

				reportProgress(null)

				return await this.sync(
					target.remoteSyncId,
					target.type,
					reportProgress,
					expandMultiPage,
					parent,
				)
			},
			isOffline: async () => isActuallyOffline(await fetchNetInfo()),
			isRateLimited: (error) =>
				error instanceof BilibiliApiError &&
				isRateLimitCode(error.data.msgCode),
			isUnreachable: (error) =>
				error instanceof BilibiliApiError && isUnreachable(error),
		})

		for (const { target, error } of report.failed) {
			const attributes = {
				'playlist.id': target.id,
				'playlist.type': target.type,
			}

			// 和单独同步时一致：断网、没有联网权限不算 bug
			if (isNetworkError(error)) {
				batchLogger.warning(
					'playlist.batch_sync.item_network_error',
					attributes,
					error,
				)
			} else {
				batchLogger.error('playlist.batch_sync.item_failed', attributes, error)
			}
		}

		batchLogger.info('playlist.batch_sync.finished', {
			'playlist.succeeded_count': report.succeeded.length,
			'playlist.failed_count': report.failed.length,
			'playlist.skipped_count': report.skipped.length,
			'playlist.stop_reason': report.stopReason ?? 'none',
		})

		return report
	}

	public get dbInstance() {
		return this.db
	}
}
