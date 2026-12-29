import { Orpheus, type LyricConsumer, type LyricsData } from '@bbplayer/orpheus'
import { fetch as fetchNetInfo } from '@react-native-community/netinfo'
import type { Span } from '@sentry/react-native'
import * as FileSystem from 'expo-file-system'
import { errAsync, okAsync, Result, ResultAsync } from 'neverthrow'

import {
	inheritSegmentLyrics,
	playbackLyricLines,
} from '@/features/player/utils/lyricTimeline'
import { useAppStore } from '@/hooks/stores/useAppStore'
import { bilibiliApi } from '@/lib/api/bilibili/api'
import {
	kugouApi as kugouApiInstance,
	type KugouApi,
} from '@/lib/api/kugou/api'
import {
	neteaseApi as neteaseApiInstance,
	type NeteaseApi,
} from '@/lib/api/netease/api'
import {
	qqMusicApi as qqMusicApiInstance,
	type QQMusicApi,
} from '@/lib/api/qqmusic/api'
import type { CustomError } from '@/lib/errors'
import { FileSystemError, LyricNotFoundError } from '@/lib/errors'
import { trackService } from '@/lib/services/trackService'
import {
	type TraceParent,
	traceOperationResult,
	traceSpan,
} from '@/lib/tracing'
import type { BilibiliTrack, Track } from '@/types/core/media'
import type {
	LyricFileData,
	LyricProviderResponseData,
	LyricSearchResult,
	ParsedLrc,
} from '@/types/player/lyrics'
import { toastAndLogError } from '@/utils/error-handling'
import log from '@/utils/log'
import { isActuallyOffline } from '@/utils/network'

const logger = log.extend('Service.Lyric')

type oldLyricFileType =
	| ParsedLrc
	| (Omit<ParsedLrc, 'rawOriginalLyrics' | 'rawTranslatedLyrics'> & {
			raw: string
	  })

class LyricService {
	private pendingLyricWrites: Promise<void> = Promise.resolve()
	constructor(
		readonly neteaseApi: NeteaseApi,
		readonly qqMusicApi: QQMusicApi,
		readonly kugouApi: KugouApi,
	) {}

	private pushLyricsToOverlaysRevision = 0
	private pushLyricsToOverlaysRequestedAt = 0
	private requestedPushLyricsTrackId: string | null = null
	private pushLyricsToOverlaysPromise: Promise<void> | null = null

	private cleanKeyword(keyword: string): string {
		const priorityRegex = /《(.+?)》|「(.+?)」/
		const priorityMatch = priorityRegex.exec(keyword)

		if (priorityMatch) {
			logger.debug('lyrics.keyword.priority_matched', {
				'lyrics.keyword': priorityMatch[1],
				'lyrics.marker': priorityMatch[2],
			})

			return priorityMatch[1] || priorityMatch[2]
		}

		const replacedKeyword = keyword.replace(/【.*?】|“.*?”/g, '').trim()
		const result = replacedKeyword.length > 0 ? replacedKeyword : keyword
		logger.debug('lyrics.keyword.cleaned', { 'lyrics.keyword': result })

		return result
	}

	/**
	 * 从多个数据源中获取最佳匹配的歌词
	 * @param track
	 * @param preciseKeyword 在提供该项时，将直接使用这个关键词搜索
	 * @returns
	 */
	public getBestMatchedLyrics(
		track: Track,
		preciseKeyword?: string,
		source?: 'auto' | 'netease' | 'qqmusic' | 'kugou',
	) {
		const keyword = preciseKeyword ?? this.cleanKeyword(track.title)
		const range = track.playbackRange

		const durationMs =
			(range && !range.segmentId ? range.sourceDuration : track.duration) * 1000

		// Keep track of abort controllers for cancellation
		const controllers: AbortController[] = []

		const createProviderPromise = (
			apiCall: (
				signal: AbortSignal,
			) => ResultAsync<LyricProviderResponseData, Error | CustomError>,
			providerName: string,
		) => {
			const controller = new AbortController()
			controllers.push(controller)

			return apiCall(controller.signal)
				.map((res) => {
					logger.debug('lyrics.provider.completed', {
						'lyrics.provider': providerName,
					})
					// If one succeeds, abort others
					controllers.forEach((c) => {
						if (c !== controller) {
							c.abort()
						}
					})

					return res
				})
				.match(
					(v) => v,
					(e) => {
						throw e
					},
				)
		}

		const providers: Promise<LyricProviderResponseData>[] = []

		if (source === 'netease' || source === undefined || source === 'auto') {
			providers.push(
				createProviderPromise(
					(signal) =>
						this.neteaseApi.searchBestMatchedLyrics(
							keyword,
							durationMs,
							signal,
						),
					'Netease',
				),
			)
		}

		if (source === 'qqmusic' || source === undefined || source === 'auto') {
			providers.push(
				createProviderPromise(
					(signal) =>
						this.qqMusicApi.searchBestMatchedLyrics(
							keyword,
							durationMs,
							signal,
						),
					'QQMusic',
				),
			)
		}

		if (source === 'kugou' || source === undefined || source === 'auto') {
			providers.push(
				createProviderPromise(
					(signal) =>
						this.kugouApi.searchBestMatchedLyrics(keyword, durationMs, signal),
					'Kugou',
				),
			)
		}

		return ResultAsync.fromPromise(Promise.any(providers), (e) => {
			// All failed
			// e will be an AggregateError if using Promise.any
			const aggregateError = e as AggregateError
			const errors = Array.from(aggregateError.errors || [])

			const errorMessages = errors
				.map((err) => {
					return err instanceof Error ? err.message : String(err)
				})
				.join('; ')

			return new LyricNotFoundError(
				`All lyric providers failed (${errors.length} providers). ${errorMessages}`,
				{ cause: e },
			)
		})
	}

	/**
	 * 优先从本地缓存中获取歌词，如果没有则从多个数据源并行查找，返回最匹配的歌词并进行缓存。
	 * @param track
	 * @param parent - 由 query 等上层流程触发时传入，作为其子 span；不传则开启新的 trace
	 * @returns
	 */
	public smartFetchLyrics(
		track: Track,
		parent?: TraceParent,
	): ResultAsync<LyricFileData, CustomError> {
		return traceOperationResult(
			{
				name: 'lyrics.smart_fetch',
				op: 'task',
				attributes: { 'track.source': track.source },
			},
			(span) => this.smartFetchLyricsImpl(track, span),
			parent,
		)
	}

	private smartFetchLyricsImpl(
		track: Track,
		span: Span,
	): ResultAsync<LyricFileData, CustomError> {
		const range = track.playbackRange

		const fetchFromNetwork = (): ResultAsync<LyricFileData, CustomError> => {
			// Bilibili 特殊处理
			if (
				!range?.segmentId &&
				track.source === 'bilibili' &&
				track.bilibiliMetadata.bvid &&
				track.bilibiliMetadata.cid
			) {
				return ResultAsync.fromSafePromise(
					this.getPreciseMusicNameOnBilibiliVideo(track.bilibiliMetadata),
				)
					.andThen((musicName) => {
						const lyricSource =
							useAppStore.getState().settings.lyricSource ?? 'auto'

						return this.getBestMatchedLyrics(track, musicName, lyricSource)
					})
					.andThen((lyrics) => this.processAndSaveLyrics(lyrics, track, span))
			}

			// 标准源处理
			const lyricSource = useAppStore.getState().settings.lyricSource ?? 'auto'

			return this.getBestMatchedLyrics(track, undefined, lyricSource).andThen(
				(lyrics) => this.processAndSaveLyrics(lyrics, track, span),
			)
		}

		return this.readCachedLyrics(track.uniqueKey, span).orElse(() => {
			span.setAttribute('lyrics.cache', 'miss')

			const match = ResultAsync.fromSafePromise(fetchNetInfo()).andThen(
				(networkState) => {
					if (isActuallyOffline(networkState)) {
						return errAsync(
							new LyricNotFoundError('当前处于离线状态，无法获取网络歌词'),
						)
					}

					return fetchFromNetwork()
				},
			)

			if (!range?.segmentId) return match

			// Only inherit on a miss. Keep the derived copy in memory until
			// the user explicitly edits it or saves a segment offset.
			return match.orElse((error) => {
				if (error.type !== 'LyricNotFound') return errAsync(error)

				return this.readCachedLyrics(range.sourceKey, span)
					.andThen((source) =>
						Result.fromThrowable(
							() => inheritSegmentLyrics(source, range, track.uniqueKey),
							() => error,
						)(),
					)
					.andThen((lyrics) => (lyrics ? okAsync(lyrics) : errAsync(error)))
					.mapErr(() => error)
			})
		})
	}

	private readCachedLyrics(uniqueKey: string, span: Span) {
		const lyricFile = new FileSystem.File(
			FileSystem.Paths.document,
			'lyrics',
			`${uniqueKey.replaceAll('::', '--')}.json`,
		)

		return ResultAsync.fromPromise(
			(async () => {
				if (!lyricFile.exists) {
					throw new Error('Cache miss')
				}

				const content = await traceSpan(
					span,
					{ name: 'io:file:read', op: 'file.read' },
					() => lyricFile.text(),
				)

				const parsedResult = Result.fromThrowable(
					() => JSON.parse(content) as LyricFileData,
					(e) => e,
				)()

				if (parsedResult.isErr()) {
					throw new Error('JSON parsing failed', { cause: parsedResult.error })
				}

				const parsed = parsedResult.value

				if (!parsed) {
					throw new Error('Invalid lyric format', {
						cause: new Error('Parsed result is null'),
					})
				}

				span.setAttribute('lyrics.cache', 'hit')

				// manualSkip 为 true 时直接返回缓存，不走网络
				if (parsed.manualSkip) {
					return parsed
				}

				if (typeof parsed.lrc !== 'string') {
					throw new Error('Invalid lyric format', {
						cause: new Error('lrc property is not a string'),
					})
				}

				return parsed
			})(),
			(e) => {
				// 抛出什么错误都无所谓的，因为我们下面会用 orElse 处理它
				return e
			},
		)
	}

	/**
	 * 标记该曲目的歌词为「已跳过」，阻止自动重新获取。
	 * 用户可随时通过手动搜索或编辑歌词来覆盖此状态。
	 */
	public skipLyric(
		uniqueKey: string,
	): ResultAsync<LyricFileData, FileSystemError> {
		const payload: LyricFileData = {
			id: uniqueKey,
			updateTime: Date.now(),
			manualSkip: true,
		}

		logger.info('lyrics.fetch.skipped', { 'track.unique_key': uniqueKey })

		return this.saveLyricsToFile(payload, uniqueKey)
	}

	// 统一处理网络返回的歌词并保存
	private processAndSaveLyrics(
		lyrics: LyricProviderResponseData,
		track: Track,
		parent?: TraceParent,
	): ResultAsync<LyricFileData, CustomError> {
		const lyricFileData: LyricFileData = {
			...lyrics,
			id: track.uniqueKey,
			updateTime: Date.now(),
		}

		logger.info('lyrics.search.completed')

		return this.saveLyricsToFile(lyricFileData, track.uniqueKey, parent)
	}

	public saveLyricsToFile(
		lyrics: LyricFileData,
		uniqueKey: string,
		parent?: TraceParent,
	): ResultAsync<LyricFileData, FileSystemError> {
		const write = this.pendingLyricWrites.then(async () => {
			const lyricFile = new FileSystem.File(
				FileSystem.Paths.document,
				'lyrics',
				`${uniqueKey.replaceAll('::', '--')}.json`,
			)

			lyricFile.parentDirectory.create({
				intermediates: true,
				idempotent: true,
			})

			const toWrite: LyricFileData = lyrics.manualSkip
				? lyrics
				: { ...lyrics, manualSkip: false }

			await traceSpan(parent, { name: 'io:file:write', op: 'file.write' }, () =>
				lyricFile.write(JSON.stringify(toWrite)),
			)
			void this.pushLyricsToOverlays(uniqueKey)

			return toWrite
		})

		// A failed write must not prevent later saves from running.
		this.pendingLyricWrites = write.then(
			() => undefined,
			() => undefined,
		)

		return ResultAsync.fromPromise(
			write,
			(cause) =>
				new FileSystemError('保存歌词文件失败', { cause, data: { uniqueKey } }),
		)
	}

	public fetchLyrics(
		item: LyricSearchResult[0],
		uniqueKey: string,
		parent?: TraceParent,
	): ResultAsync<LyricFileData, Error> {
		switch (item.source) {
			case 'netease':
				return this.neteaseApi
					.getLyrics(item.remoteId)
					.andThen((lyrics) => okAsync(this.neteaseApi.parseLyrics(lyrics)))
					.andThen((lyrics) => {
						return okAsync({
							...lyrics,
							id: uniqueKey,
							updateTime: Date.now(),
						} as LyricFileData)
					})
					.andThen((lyrics) => {
						return this.saveLyricsToFile(lyrics, uniqueKey, parent)
					})
			case 'qqmusic':
				return this.qqMusicApi
					.getLyrics(item.remoteId)
					.andThen((lyrics) => okAsync(this.qqMusicApi.parseLyrics(lyrics)))
					.andThen((lyrics) => {
						return okAsync({
							...lyrics,
							id: uniqueKey,
							updateTime: Date.now(),
						} as LyricFileData)
					})
					.andThen((lyrics) => {
						return this.saveLyricsToFile(lyrics, uniqueKey, parent)
					})
			case 'kugou':
				return this.kugouApi
					.getLyrics(item.remoteId)
					.andThen((lyrics) => okAsync(this.kugouApi.parseLyrics(lyrics)))
					.andThen((lyrics) => {
						return okAsync({
							...lyrics,
							id: uniqueKey,
							updateTime: Date.now(),
						} as LyricFileData)
					})
					.andThen((lyrics) => {
						return this.saveLyricsToFile(lyrics, uniqueKey, parent)
					})
			default:
				return errAsync(new Error('未知歌曲源'))
		}
	}

	/**
	 * 迁移旧版歌词格式
	 * 优化：增加标记文件检测，避免每次重启都遍历目录
	 */
	public async migrateFromOldFormat() {
		const lyricsDir = new FileSystem.Directory(
			FileSystem.Paths.document,
			'lyrics',
		)

		const migrationMarker = new FileSystem.File(lyricsDir, '.migration_v2_done')

		try {
			if (!lyricsDir.exists) return

			// 1. 检查标记文件，如果存在说明已经迁移过了，直接跳过
			if (migrationMarker.exists) {
				return
			}

			logger.info('lyrics.migration.started')
			const lyricFiles = lyricsDir.list()
			let migrationFailed = false

			for (const file of lyricFiles) {
				if (file instanceof FileSystem.Directory) continue

				// 跳过标记文件本身
				if (file.name.startsWith('.')) continue

				if (!file.name.endsWith('.json')) continue

				try {
					// oxlint-disable-next-line no-await-in-loop
					const content = await file.text()
					let parsed: oldLyricFileType | LyricFileData | ParsedLrc

					try {
						parsed = JSON.parse(content) as
							| oldLyricFileType
							| LyricFileData
							| ParsedLrc
					} catch {
						continue
					}

					// 检查是否已经是新格式 (包含 lrc 字段)
					if ('lrc' in parsed) continue

					// 还原 ID
					const uniqueKey = file.name
						.replace('.json', '')
						.replaceAll('--', '::')

					// 提取数据
					let newLrc = ''
					let newTlyric: string | undefined
					let oldOffset: number | undefined

					if ('raw' in parsed && typeof parsed.raw === 'string') {
						const parts = parsed.raw.split('\n\n')
						newLrc = parts[0]
						newTlyric = parts.length > 1 ? parts[1] : undefined
						// 旧的 raw 格式通常没有外层的 offset 字段，或者在 parsed 对象上
						oldOffset = parsed.offset
					} else if ('rawOriginalLyrics' in parsed) {
						newLrc = parsed.rawOriginalLyrics || ''
						newTlyric = parsed.rawTranslatedLyrics
						oldOffset = parsed.offset
					}

					if (!newLrc) continue

					const newLyricData: LyricFileData = {
						id: uniqueKey,
						updateTime: Date.now(),
						lrc: newLrc,
						tlyric: newTlyric,
						misc: {
							// 迁移用户手动设置的 offset
							userOffset: oldOffset,
						},
					}

					// oxlint-disable-next-line no-await-in-loop
					const saved = await this.saveLyricsToFile(newLyricData, uniqueKey)

					if (saved.isErr()) throw saved.error
				} catch (e) {
					migrationFailed = true
					logger.warning(
						'lyrics.migration.file_failed',
						{ 'lyrics.file_name': file.name },
						e,
					)
				}
			}

			if (migrationFailed) {
				logger.warning('lyrics.migration.retry_pending')

				return
			}

			migrationMarker.create()
			logger.info('lyrics.migration.completed')
		} catch (e) {
			toastAndLogError('迁移歌词格式失败', e, 'Service.Lyric')
		}
	}

	public async getPreciseMusicNameOnBilibiliVideo(
		metadata: BilibiliTrack['bilibiliMetadata'],
	) {
		if (!metadata.cid || !metadata.bvid) return undefined

		const result = await bilibiliApi
			.getWebPlayerInfo({ bvid: metadata.bvid, cid: metadata.cid })
			.andThen((res) => {
				if (!res.bgm_info) {
					return errAsync(new Error('没有获取到歌曲信息'))
				}

				const filteredResult = /《(.+?)》/.exec(res.bgm_info.music_title)
				logger.debug('lyrics.music.recognized', {
					'lyrics.music_title': res.bgm_info.music_title,
				})

				if (filteredResult?.[1]) {
					return okAsync(filteredResult[1])
				}

				return okAsync(res.bgm_info.music_title)
			})

		if (result.isErr()) {
			return undefined
		}

		return result.value
	}

	/**
	 * 清除所有已缓存的歌词
	 * @returns
	 */
	public clearAllLyrics(): Result<true, unknown> {
		const lyricsDir = new FileSystem.Directory(
			FileSystem.Paths.document,
			'lyrics',
		)

		return Result.fromThrowable(() => {
			if (!lyricsDir.exists) {
				logger.debug('lyrics.cache.absent')

				return true as const
			}

			lyricsDir.delete()
			lyricsDir.create({
				intermediates: true,
				idempotent: true,
			})
			logger.info('lyrics.cache.cleared')

			return true as const
		})()
	}

	/**
	 * 立即推送指定曲目的歌词到桌面歌词、状态栏和车载歌词
	 */
	public pushLyricsToOverlays(trackId: string): Promise<void> {
		const wantDesktop = Orpheus.isDesktopLyricsShown
		const wantStatusBar = Orpheus.isStatusBarLyricsEnabled
		const wantCar = Orpheus.isCarLyricsEnabled

		if (!wantDesktop && !wantStatusBar && !wantCar) return Promise.resolve()

		this.pushLyricsToOverlaysRevision += 1
		this.pushLyricsToOverlaysRequestedAt = Date.now()
		this.requestedPushLyricsTrackId = trackId

		if (!this.pushLyricsToOverlaysPromise) {
			const promise = this.drainPushLyricsToOverlays()
			this.pushLyricsToOverlaysPromise = promise.finally(() => {
				this.pushLyricsToOverlaysPromise = null
			})
		}

		return this.pushLyricsToOverlaysPromise
	}

	private async drainPushLyricsToOverlays(): Promise<void> {
		while (this.requestedPushLyricsTrackId !== null) {
			let revision = this.pushLyricsToOverlaysRevision

			while (true) {
				const remainingDelay = Math.max(
					0,
					this.pushLyricsToOverlaysRequestedAt + 300 - Date.now(),
				)

				if (remainingDelay > 0) {
					await new Promise<void>((resolve) =>
						setTimeout(resolve, remainingDelay),
					)
				}

				if (revision === this.pushLyricsToOverlaysRevision) break
				revision = this.pushLyricsToOverlaysRevision
			}

			const trackId = this.requestedPushLyricsTrackId
			this.requestedPushLyricsTrackId = null
			await this.performPushLyricsToOverlays(trackId, revision)
		}
	}

	private async performPushLyricsToOverlays(
		trackId: string,
		revision: number,
	): Promise<void> {
		if (revision !== this.pushLyricsToOverlaysRevision) return

		try {
			const currentOrpheusTrack = await Orpheus.getCurrentTrack()

			if (currentOrpheusTrack && currentOrpheusTrack.id !== trackId) {
				logger.debug('lyrics.overlay.stale_track', {
					'track.id': trackId,
					'lyrics.current_id': currentOrpheusTrack.id,
				})

				return
			}

			if (revision !== this.pushLyricsToOverlaysRevision) return

			const trackResult = await trackService.getTrackByUniqueKey(trackId)

			if (trackResult.isErr()) throw trackResult.error

			if (revision !== this.pushLyricsToOverlaysRevision) return
			const lyricsResult = await this.smartFetchLyrics(trackResult.value)

			if (revision !== this.pushLyricsToOverlaysRevision) return

			if (lyricsResult.isErr()) throw lyricsResult.error

			const lyrics = lyricsResult.value

			if (!lyrics.lrc) {
				// 歌词为空（如 manualSkip 或搜索失败），隐藏所有 overlay
				await Orpheus.clearOverlays()

				return
			}

			const range = trackResult.value.playbackRange
			const parsedLines = playbackLyricLines(lyrics, range)

			if (!parsedLines.length) {
				await Orpheus.clearOverlays()

				return
			}

			const orpheusLyrics = parsedLines.map((line) => ({
				timestamp: line.startTime / 1000,
				endTime: line.endTime / 1000,
				text: line.content,
				translation: line.translation,
				romaji: line.romaji,
				spans: line.isDynamic
					? line.spans.map((span) => ({
							text: span.text,
							startTime: span.startTime,
							endTime: span.endTime,
							duration: span.duration,
						}))
					: undefined,
			}))

			if (revision !== this.pushLyricsToOverlaysRevision) return

			const payload: LyricsData = {
				lyrics: orpheusLyrics,
				offset: range ? 0 : (lyrics.misc?.userOffset ?? 0),
			}

			const consumers: LyricConsumer[] = []

			if (Orpheus.isDesktopLyricsShown) {
				consumers.push('desktop')
			}

			if (Orpheus.isStatusBarLyricsEnabled) {
				consumers.push('statusBar')
			}

			if (Orpheus.isCarLyricsEnabled) {
				consumers.push('car')
			}

			if (consumers.length > 0) {
				await Orpheus.setLyrics(payload, consumers)
			}
		} catch (e) {
			logger.warning('lyrics.overlay.update_failed', {}, e)
		}
	}

	/**
	 * 预加载下一首歌曲的歌词
	 */
	public async preloadNextTrackLyrics() {
		try {
			// 原生按随机播放与循环模式算出真正的下一首，不必读回整个队列
			const { next: nextOrpheusTrack } = await Orpheus.getAdjacentTracks()

			if (nextOrpheusTrack?.id) {
				const nextTrackResult = await trackService.getTrackByUniqueKey(
					nextOrpheusTrack.id,
				)

				if (nextTrackResult.isOk() && nextTrackResult.value) {
					logger.debug('lyrics.preload.started', {
						'lyrics.title': nextTrackResult.value.title,
					})
					void this.smartFetchLyrics(nextTrackResult.value)
				}
			}
		} catch (e) {
			logger.warning('lyrics.preload.failed', {}, e)
		}
	}
}

const lyricService = new LyricService(
	neteaseApiInstance,
	qqMusicApiInstance,
	kugouApiInstance,
)

export default lyricService
