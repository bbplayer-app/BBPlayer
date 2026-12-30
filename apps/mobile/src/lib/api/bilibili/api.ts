import { errAsync, okAsync, ResultAsync } from 'neverthrow'
import { fetch } from 'react-native-nitro-fetch'

import { useAppStore } from '@/hooks/stores/useAppStore'
import { BilibiliApiError } from '@/lib/errors/thirdparty/bilibili'
import type { TraceParent } from '@/lib/tracing'
import type {
	BilibiliCaptchaTokenData,
	BilibiliCommentsResponse,
	BilibiliGarbAssetBagResponse,
	BilibiliGarbBenefitResponse,
	BilibiliGarbSearchResponse,
	BilibiliGarbSuitDetailResponse,
	BilibiliNavInfo,
	BilibiliReplyCommentsResponse,
	BilibiliSearchSuggestionItem,
	BilibiliSmsLoginData,
	BilibiliSmsSendData,
	BilibiliSubtitleBody,
	BilibiliToViewVideoList,
	BilibiliWebPlayerInfo,
} from '@/types/apis/bilibili'
import {
	type BilibiliAudioStreamParams,
	type BilibiliAudioStreamResponse,
	type BilibiliCollection,
	type BilibiliCollectionAllContents,
	type BilibiliSeriesMetadata,
	type BilibiliSeriesArchives,
	type BilibiliDealFavoriteForOneVideoResponse,
	type BilibiliFavoriteListAllContents,
	type BilibiliFavoriteListContents,
	type BilibiliHistoryVideo,
	type BilibiliHotSearch,
	type BilibiliMultipageVideo,
	type BilibiliPlaylist,
	BilibiliQrCodeLoginStatus,
	type BilibiliSearchVideo,
	type BilibiliSearchUser,
	type BilibiliUserInfo,
	type BilibiliUserRelation,
	type BilibiliFollowingsResponse,
	type BilibiliFollowingProfile,
	type BilibiliFollowingGroup,
	type BilibiliUserUploadedVideosResponse,
	type BilibiliUserUploadedVideosOrder,
	type BilibiliSpaceCollectionsResponse,
	type BilibiliVideoDetails,
} from '@/types/apis/bilibili'
import type { BilibiliTrack } from '@/types/core/media'
import log from '@/utils/log'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

import {
	type ApiClient,
	bilibiliApiClient,
	BILIBILI_WEB_USER_AGENT,
} from './client'
import { bv2av } from './utils'
import getWbiEncodedParams from './wbi'

const logger = log.extend('3Party.Bilibili.Api')

/**
 * Bilibili passport API 请求所使用的 User-Agent
 */
const PASSPORT_UA =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BiliApp/6.66.0'

/**
 * B站 API 客户端类
 */
export class BilibiliApi {
	constructor(private readonly client: ApiClient = bilibiliApiClient) {}

	/**
	 * 返回一个把请求 span 挂到指定 parent 下的新实例。
	 * @param parent - 当前业务流程的 span，为空时不产生 span。
	 */
	withTrace(parent: TraceParent) {
		return new BilibiliApi(this.client.withTrace(parent))
	}

	/**
	 * 获取用户观看历史记录
	 */
	getHistory({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliHistoryVideo[],
		BilibiliApiError
	> {
		return this.client.get<BilibiliHistoryVideo[]>({
			endpoint: '/x/v2/history',
			signal,
		})
	}

	/**
	 * 获取分区热门视频
	 */
	getPopularVideos({
		partition,
		signal,
	}: {
		partition: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliVideoDetails[], BilibiliApiError> {
		return this.client
			.get<{
				list: BilibiliVideoDetails[]
			} | null>({
				endpoint: `/x/web-interface/ranking/v2?rid=${partition}`,
				signal,
			})
			.map((response) => response?.list ?? [])
	}

	/**
	 * 获取用户收藏夹列表
	 */
	getFavoritePlaylists({
		userMid,
		signal,
	}: {
		userMid: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliPlaylist[], BilibiliApiError> {
		return this.client
			.get<{
				list: BilibiliPlaylist[] | null
			} | null>({
				endpoint: `/x/v3/fav/folder/created/list-all?up_mid=${userMid}`,
				signal,
			})
			.map((response) => response?.list ?? [])
	}

	/**
	 * 创建收藏夹
	 */
	createFavoriteFolder({
		title,
		intro,
		cover,
		privacy = 0,
	}: {
		title: string
		intro?: string
		cover?: string
		privacy?: 0 | 1
	}): ResultAsync<
		{ id: number; title: string; mid: number; fid: number },
		BilibiliApiError
	> {
		return this.client.postWithCsrf<{
			id: number
			fid: number
			mid: number
			title: string
		}>({
			endpoint: '/x/v3/fav/folder/add',
			payload: {
				title,
				intro: intro ?? '',
				privacy: String(privacy),
				cover: cover ?? '',
			},
		})
	}

	/**
	 * 搜索视频
	 */
	searchVideos({
		keyword,
		page,
		skipCookie,
		signal,
	}: {
		keyword: string
		page: number
		skipCookie?: boolean
		signal?: AbortSignal
	}): ResultAsync<
		{ result: BilibiliSearchVideo[]; numPages: number },
		BilibiliApiError
	> {
		const params = getWbiEncodedParams({
			keyword,
			search_type: 'video',
			page: page.toString(),
		})

		return params
			.andThen((encodedParams) => {
				return this.client.get<{
					result: BilibiliSearchVideo[]
					numPages: number
				}>({
					endpoint: '/x/web-interface/wbi/search/type',
					params: encodedParams,
					skipCookie,
					signal,
				})
			})
			.andThen((res) => {
				if (!res.result) {
					res.result = []
				}

				// search_type=video 也会混入 type 为 ketang（B站课堂）的条目，
				// 这类条目不是稿件，bvid 为空，无法作为 track 录入本地
				res.result = res.result.filter(
					(item) => item.type !== 'ketang' && !!item.bvid,
				)

				return okAsync(res)
			})
	}

	/**
	 * 搜索 UP 主
	 */
	searchUsers({
		keyword,
		page = 1,
		skipCookie,
		signal,
	}: {
		keyword: string
		page?: number
		skipCookie?: boolean
		signal?: AbortSignal
	}): ResultAsync<
		{ result: BilibiliSearchUser[]; numPages: number },
		BilibiliApiError
	> {
		const params = getWbiEncodedParams({
			keyword,
			search_type: 'bili_user',
			page: page.toString(),
		})

		return params
			.andThen((encodedParams) => {
				return this.client.get<{
					result: BilibiliSearchUser[]
					numPages: number
				}>({
					endpoint: '/x/web-interface/wbi/search/type',
					params: encodedParams,
					skipCookie,
					signal,
				})
			})
			.andThen((res) => {
				if (!res.result) {
					res.result = []
				}

				return okAsync(res)
			})
	}

	/**
	 * 获取热门搜索关键词
	 */
	getHotSearches({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliHotSearch[],
		BilibiliApiError
	> {
		return this.client
			.get<{
				trending: { list: BilibiliHotSearch[] }
			} | null>({
				endpoint: '/x/web-interface/search/square',
				params: {
					limit: '10',
				},
				signal,
			})
			.map((response) => response?.trending.list ?? [])
	}

	/**
	 * 获取搜索建议
	 */
	getSearchSuggestions({
		term,
		signal,
	}: {
		term: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliSearchSuggestionItem[], BilibiliApiError> {
		const params = new URLSearchParams()
		params.append('main_ver', 'v1')
		params.append('term', term)
		const bilibiliCookie = useAppStore.getState().bilibiliCookie

		if (bilibiliCookie?.mid) {
			params.append('userid', bilibiliCookie.mid)
		}

		const url = `https://s.search.bilibili.com/main/suggest?${params.toString()}`

		// 这个接口的响应结构是 { code, result } 而不是 { code, data }，不能走 client.get
		return this.client.traceFetch(
			url,
			{ method: 'GET', signal },
			(response, span) => {
				if (!response.ok) {
					return errAsync(
						new BilibiliApiError({
							message: `请求 bilibili API 失败: ${response.status} ${response.statusText}`,
							msgCode: response.status,
							type: 'RequestFailed',
						}),
					)
				}

				return ResultAsync.fromPromise(
					response.json() as Promise<{
						code: number
						result: { tag: BilibiliSearchSuggestionItem[] }
					}>,
					(error) =>
						new BilibiliApiError({
							message: error instanceof Error ? error.message : String(error),
							type: 'ResponseFailed',
						}),
				).andThen((data) => {
					span.setAttribute('bilibili.code', data.code)

					if (data.code !== 0) {
						return errAsync(
							new BilibiliApiError({
								message: `获取搜索建议失败: ${data.code}`,
								msgCode: data.code,
								type: 'ResponseFailed',
							}),
						)
					}

					return okAsync(data.result.tag)
				})
			},
		)
	}

	/**
	 * 获取完整音频流信息，保留主地址和备用地址供节点测速使用。
	 */
	getAudioStreamInfo({
		bvid,
		cid,
		audioQuality = 30280,
		signal,
	}: {
		bvid: string
		cid: number
		audioQuality?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliAudioStreamResponse, BilibiliApiError> {
		const wbiParams = getWbiEncodedParams({
			bvid,
			cid: String(cid),
			fnval: '4048',
			fnver: '0',
			fourk: '1',
			qlt: String(audioQuality),
			voice_balance: '1',
		})

		return wbiParams.andThen((encodedParams) => {
			return this.client.get<BilibiliAudioStreamResponse>({
				endpoint: '/x/player/wbi/playurl',
				params: encodedParams,
				headers: { 'User-Agent': BILIBILI_WEB_USER_AGENT },
				signal,
			})
		})
	}

	/** 优先级（在 dolby 和 hi-res 都开启的情况下）：dolby > hi-res > normal。 */
	getAudioStream(
		params: BilibiliAudioStreamParams,
	): ResultAsync<
		Exclude<BilibiliTrack['bilibiliMetadata']['bilibiliStreamUrl'], undefined>,
		BilibiliApiError
	> {
		const { audioQuality, enableDolby, enableHiRes } = params

		return this.getAudioStreamInfo(params).andThen((response) => {
			const { dash, durl, volume } = response

			if (!dash) {
				if (!durl?.[0]) {
					return errAsync(
						new BilibiliApiError({
							message: '请求到的流数据不包含 dash 或 durl 任一字段',
							type: 'AudioStreamError',
						}),
					)
				}

				logger.debug('bilibili.stream.legacy_selected')

				return okAsync({
					url: durl[0].url,
					quality: 114514,
					getTime: Date.now() + 60 * 1000, // Add 60s buffer
					type: 'mp4' as const,
					volume,
				})
			}

			if (enableDolby && dash?.dolby?.audio && dash.dolby.audio.length > 0) {
				logger.debug('bilibili.stream.dolby_selected')

				return okAsync({
					url: dash.dolby.audio[0].baseUrl,
					quality: dash.dolby.audio[0].id,
					getTime: Date.now() + 60 * 1000, // Add 60s buffer
					type: 'dash' as const,
					volume,
				})
			}

			if (enableHiRes && dash?.flac?.audio) {
				logger.debug('bilibili.stream.hires_selected')

				return okAsync({
					url: dash.flac.audio.baseUrl,
					quality: dash.flac.audio.id,
					getTime: Date.now() + 60 * 1000, // Add 60s buffer
					type: 'dash' as const,
					volume,
				})
			}

			if (!dash?.audio || dash.audio.length === 0) {
				logger.error('bilibili.stream.invalid', {
					'bilibili.has_dash': !!response.dash,
					'bilibili.has_durl': !!response.durl,
				})

				return errAsync(
					new BilibiliApiError({
						message: '未找到有效的音频流数据',
						type: 'AudioStreamError',
					}),
				)
			}

			let stream:
				| BilibiliTrack['bilibiliMetadata']['bilibiliStreamUrl']
				| null = null

			const getTime = Date.now() + 60 * 1000 // 加 60s 提前量

			// 尝试找到指定质量的音频流
			const targetAudio = dash.audio.find((audio) => audio.id === audioQuality)

			if (targetAudio) {
				stream = {
					url: targetAudio.baseUrl,
					quality: targetAudio.id,
					getTime,
					type: 'dash',
					volume,
				}
				logger.debug('bilibili.stream.quality_selected', {
					'bilibili.quality': audioQuality,
				})
			} else {
				// Fallback: 使用最高质量如果未找到指定质量
				logger.warning('bilibili.stream.quality_fallback', {
					'bilibili.requested_quality': audioQuality,
					'bilibili.available_qualities': dash.audio.map((a) => a.id),
				})
				const highestQualityAudio = dash.audio[0]

				if (highestQualityAudio) {
					stream = {
						url: highestQualityAudio.baseUrl,
						quality: highestQualityAudio.id,
						getTime,
						type: 'dash',
						volume,
					}
				}
			}

			if (!stream) {
				logger.error('bilibili.stream.unavailable', {
					'bilibili.has_dash': !!response.dash,
					'bilibili.has_durl': !!response.durl,
				})

				return errAsync(
					new BilibiliApiError({
						message: '未能确定 any 可用的音频流',
						type: 'AudioStreamError',
					}),
				)
			}

			return okAsync(stream)
		})
	}

	/**
	 * 获取视频分P列表
	 */
	getPageList({
		bvid,
		signal,
	}: {
		bvid: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliMultipageVideo[], BilibiliApiError> {
		return this.client.get<BilibiliMultipageVideo[]>({
			endpoint: '/x/player/pagelist',
			params: {
				bvid,
			},
			signal,
		})
	}

	/**
	 * 获取登录本人信息
	 */
	getUserInfo({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliUserInfo,
		BilibiliApiError
	> {
		return this.client.get<BilibiliUserInfo>({
			endpoint: '/x/space/myinfo',
			signal,
		})
	}

	/**
	 * 获取账号导航信息（登录态与大会员状态）
	 */
	getNavInfo({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliNavInfo,
		BilibiliApiError
	> {
		return this.client.get<BilibiliNavInfo>({
			endpoint: '/x/web-interface/nav',
			signal,
		})
	}

	getUserRelation({
		mid,
		signal,
	}: {
		mid: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliUserRelation, BilibiliApiError> {
		return this.client.get<BilibiliUserRelation>({
			endpoint: '/x/relation',
			params: { fid: mid.toString() },
			signal,
		})
	}

	setUserFollowing({
		mid,
		following,
	}: {
		mid: number
		following: boolean
	}): ResultAsync<boolean, BilibiliApiError> {
		return (
			this.client
				.postWithCsrf<null>({
					endpoint: '/x/relation/modify',
					payload: {
						fid: mid.toString(),
						act: following ? '1' : '2',
						re_src: '11',
					},
				})
				// 成功响应没有 data；转换为确认值，避免解包时将空值当成失败。
				.map(() => true)
		)
	}

	getFollowings({
		mid,
		pn,
		signal,
	}: {
		mid: number
		pn: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliFollowingsResponse, BilibiliApiError> {
		return this.client.get<BilibiliFollowingsResponse>({
			endpoint: '/x/relation/followings',
			params: { vmid: mid.toString(), pn: pn.toString(), ps: '50' },
			signal,
		})
	}

	/** 搜索当前账号的关注列表。 */
	searchFollowings({
		mid,
		keyword,
		pn,
		signal,
	}: {
		mid: number
		keyword: string
		pn: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliFollowingsResponse, BilibiliApiError> {
		return this.client.get<BilibiliFollowingsResponse>({
			endpoint: '/x/relation/followings/search',
			params: {
				vmid: mid.toString(),
				name: keyword,
				pn: pn.toString(),
				ps: '50',
			},
			signal,
		})
	}

	/** 获取当前账号的关注分组（包括默认分组和特别关注）。 */
	getFollowingGroups({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliFollowingGroup[],
		BilibiliApiError
	> {
		return this.client
			.get<BilibiliFollowingGroup[] | null>({
				endpoint: '/x/relation/tags',
				signal,
			})
			.map((groups) => groups ?? [])
	}

	/** 分页获取当前账号的分组成员；该接口直接返回数组。 */
	getFollowingGroupMembers({
		tagId,
		pn,
		signal,
	}: {
		tagId: number
		pn: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliFollowingProfile[], BilibiliApiError> {
		return this.client
			.get<BilibiliFollowingProfile[] | null>({
				endpoint: '/x/relation/tag',
				params: { tagid: tagId.toString(), pn: pn.toString(), ps: '20' },
				signal,
			})
			.map((members) => members ?? [])
	}

	/**
	 * 获取别人用户信息
	 */
	getOtherUserInfo({
		mid,
		signal,
	}: {
		mid: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliUserInfo, BilibiliApiError> {
		const params = getWbiEncodedParams({
			mid: mid.toString(),
		})

		return params.andThen((encodedParams) => {
			return this.client.get<BilibiliUserInfo>({
				endpoint: '/x/space/wbi/acc/info',
				params: encodedParams,
				signal,
			})
		})
	}

	/**
	 * 获取收藏夹内容(分页)
	 */
	getFavoriteListContents({
		favoriteId,
		pn,
		signal,
	}: {
		favoriteId: number
		pn: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliFavoriteListContents, BilibiliApiError> {
		return this.client.get<BilibiliFavoriteListContents>({
			endpoint: '/x/v3/fav/resource/list',
			params: {
				media_id: favoriteId.toString(),
				pn: pn.toString(),
				ps: '40',
			},
			signal,
		})
	}

	/**
	 * 搜索收藏夹内容
	 * @param favoriteId 如果是全局搜索，随意提供一个**有效**的收藏夹 ID 即可
	 */
	searchFavoriteListContents({
		favoriteId,
		scope,
		pn,
		keyword,
		signal,
	}: {
		favoriteId: number
		scope: 'all' | 'this'
		pn: number
		keyword: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliFavoriteListContents, BilibiliApiError> {
		return this.client
			.get<BilibiliFavoriteListContents>({
				endpoint: '/x/v3/fav/resource/list',
				params: {
					media_id: favoriteId.toString(),
					pn: pn.toString(),
					ps: '40',
					keyword,
					type: scope === 'this' ? '0' : '1',
				},
				signal,
			})
			.andThen((res) => {
				res.medias ??= []

				return okAsync(res)
			})
	}

	/**
	 * 获取收藏夹所有视频内容（仅bvid和类型）
	 * 此接口用于获取收藏夹内所有视频的bvid，常用于批量操作前获取所有目标ID
	 */
	getFavoriteListAllContents({
		favoriteId,
		signal,
	}: {
		favoriteId: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliFavoriteListAllContents, BilibiliApiError> {
		return this.client
			.get<BilibiliFavoriteListAllContents>({
				endpoint: '/x/v3/fav/resource/ids',
				params: {
					media_id: favoriteId.toString(),
				},
				signal,
			})
			.map((response) => response.filter((item) => item.type === 2)) // 过滤非视频稿件 (type 2 is video)
	}

	/**
	 * 获取视频详细信息
	 */
	getVideoDetails({
		bvid,
		signal,
	}: {
		bvid: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliVideoDetails, BilibiliApiError> {
		return this.client.get<BilibiliVideoDetails>({
			endpoint: '/x/web-interface/view',
			params: {
				bvid,
			},
			signal,
		})
	}

	/**
	 * 批量删除收藏夹内容
	 */
	batchDeleteFavoriteListContents({
		favoriteId,
		bvids,
	}: {
		favoriteId: number
		bvids: string[]
	}): ResultAsync<0, BilibiliApiError> {
		const resourcesIds = bvids.map((bvid) => `${bv2av(bvid)}:2`)

		return this.client.postWithCsrf<0>({
			endpoint: '/x/v3/fav/resource/batch-del',
			payload: {
				resources: resourcesIds.join(','),
				media_id: String(favoriteId),
				platform: 'web',
			},
		})
	}

	/**
	 * 获取用户追更的视频合集/收藏夹（非用户自己创建的）列表
	 */
	getCollectionsList({
		pageNumber,
		mid,
		signal,
	}: {
		pageNumber: number
		mid: number
		signal?: AbortSignal
	}): ResultAsync<
		{ list: BilibiliCollection[]; count: number; hasMore: boolean },
		BilibiliApiError
	> {
		return this.client
			.get<{
				list: BilibiliCollection[]
				count: number
				has_more: boolean
			}>({
				endpoint: '/x/v3/fav/folder/collected/list',
				params: {
					pn: pageNumber.toString(),
					ps: '20', // Page size
					up_mid: mid.toString(),
					platform: 'web',
				},
				signal,
			})
			.map((response) => ({
				list: response.list ?? [],
				count: response.count,
				hasMore: response.has_more,
			}))
	}

	/**
	 * 获取合集详细信息和完整内容
	 */
	getCollectionAllContents({
		collectionId,
		signal,
	}: {
		collectionId: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliCollectionAllContents, BilibiliApiError> {
		return this.client.get<BilibiliCollectionAllContents>({
			endpoint: '/x/space/fav/season/list',
			params: {
				season_id: collectionId.toString(),
				ps: '20', // Page size, adjust if needed
				pn: '1', // Start from page 1
			},
			signal,
		})
	}

	getSeriesMetadata({
		seriesId,
		signal,
	}: {
		seriesId: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliSeriesMetadata['meta'], BilibiliApiError> {
		return this.client
			.get<BilibiliSeriesMetadata>({
				endpoint: '/x/series/series',
				params: { series_id: String(seriesId) },
				signal,
			})
			.map(({ meta }) => meta)
	}

	getSeriesArchivesPage({
		seriesId,
		mid,
		pageNumber,
		pageSize = 20,
		signal,
	}: {
		seriesId: number
		mid: number
		pageNumber: number
		pageSize?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliSeriesArchives, BilibiliApiError> {
		return this.client.get<BilibiliSeriesArchives>({
			endpoint: '/x/series/archives',
			params: {
				mid: String(mid),
				series_id: String(seriesId),
				ps: String(pageSize),
				pn: String(pageNumber),
			},
			signal,
		})
	}

	/** 仅供用户主动同步时全量读取；系列页面逐页请求。 */
	getSeriesAllContents({
		seriesId,
		signal,
		onPage,
	}: {
		seriesId: number
		signal?: AbortSignal
		onPage?: (loaded: number, total: number) => void
	}): ResultAsync<BilibiliCollectionAllContents, BilibiliApiError> {
		return ResultAsync.fromPromise(
			(async () => {
				const meta = await returnOrThrowAsync(
					this.getSeriesMetadata({ seriesId, signal }),
				)

				const user = await this.getOtherUserInfo({ mid: meta.mid, signal })

				// 未登录时用户信息可能返回 -352，仍可用占位名。HTTP 限流时停止请求。
				if (
					user.isErr() &&
					(user.error.data.msgCode === 412 || user.error.data.msgCode === 429)
				) {
					throw user.error
				}

				const medias: BilibiliCollectionAllContents['medias'] = []
				const pageSize = 100

				for (let page = 1; ; page += 1) {
					// oxlint-disable-next-line no-await-in-loop
					const result = await returnOrThrowAsync(
						this.getSeriesArchivesPage({
							seriesId,
							mid: meta.mid,
							pageNumber: page,
							pageSize,
							signal,
						}),
					)

					for (const archive of result.archives ?? []) {
						medias.push({
							id: archive.aid,
							bvid: archive.bvid,
							title: archive.title,
							cover: archive.pic,
							duration: archive.duration,
							pubtime: archive.pubdate * 1000,
							upper: {
								mid: archive.upMid,
								name: user.isOk() ? user.value.name : `UP主 ${meta.mid}`,
							},
							cnt_info: { collect: 0, play: 0, danmaku: 0 },
						})
					}

					onPage?.(medias.length, result.page.total)

					if (!result.archives?.length || medias.length >= result.page.total)
						break
				}

				return {
					info: {
						id: meta.series_id,
						season_type: 0,
						title: meta.name,
						cover: medias[0]?.cover ?? '',
						media_count: meta.total,
						intro: meta.description,
						upper: {
							mid: meta.mid,
							name: user.isOk() ? user.value.name : `UP主 ${meta.mid}`,
						},
						cnt_info: { collect: 0, play: 0, danmaku: 0 },
					},
					medias,
				}
			})(),
			(error) =>
				error instanceof BilibiliApiError
					? error
					: new BilibiliApiError({
							message: `获取系列失败: ${String(error)}`,
							type: 'RequestFailed',
							cause: error,
						}),
		)
	}

	/**
	 * 单个视频添加/删除到多个收藏夹
	 */
	dealFavoriteForOneVideo({
		bvid,
		addToFavoriteIds,
		delInFavoriteIds,
	}: {
		bvid: string
		addToFavoriteIds: string[]
		delInFavoriteIds: string[]
	}): ResultAsync<BilibiliDealFavoriteForOneVideoResponse, BilibiliApiError> {
		const avid = bv2av(bvid)
		const addToFavoriteIdsCombined = addToFavoriteIds.join(',')
		const delInFavoriteIdsCombined = delInFavoriteIds.join(',')

		const data = {
			rid: String(avid),
			add_media_ids: addToFavoriteIdsCombined,
			del_media_ids: delInFavoriteIdsCombined,
			type: '2',
		}

		return this.client.postWithCsrf<BilibiliDealFavoriteForOneVideoResponse>({
			endpoint: '/x/v3/fav/resource/deal',
			payload: data,
		})
	}

	/**
	 * 获取目标视频的收藏情况
	 */
	getTargetVideoFavoriteStatus({
		userMid,
		bvid,
		signal,
	}: {
		userMid: number
		bvid: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliPlaylist[], BilibiliApiError> {
		const avid = bv2av(bvid)

		return this.client
			.get<{ list: BilibiliPlaylist[] | null } | null>({
				endpoint: '/x/v3/fav/folder/created/list-all',
				params: {
					up_mid: userMid.toString(),
					rid: String(avid),
					type: '2',
				},
				signal,
			})
			.map((response) => response?.list ?? [])
	}

	/**
	 * 上报观看记录
	 */
	reportPlaybackHistory({
		bvid,
		cid,
		progress,
	}: {
		bvid: string
		cid: number
		progress: number
	}): ResultAsync<0, BilibiliApiError> {
		const avid = bv2av(bvid)

		const data = {
			aid: String(avid),
			cid: String(cid),
			progress: Math.floor(progress).toString(),
		}

		return this.client.postWithCsrf<0>({
			endpoint: '/x/v2/history/report',
			payload: data,
		})
	}

	/**
	 * 查询用户投稿视频明细
	 * 可通过 keyword 搜索用户发布的视频
	 */
	getUserUploadedVideos({
		mid,
		pn,
		keyword,
		order = 'pubdate',
		pageSize = 30,
		signal,
	}: {
		mid: number
		pn: number
		keyword?: string
		order?: BilibiliUserUploadedVideosOrder
		pageSize?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliUserUploadedVideosResponse, BilibiliApiError> {
		const params = getWbiEncodedParams({
			mid: mid.toString(),
			pn: pn.toString(),
			keyword: keyword ?? '',
			order,
			ps: pageSize.toString(),
		})

		return params.andThen((encodedParams) => {
			return this.client.get<BilibiliUserUploadedVideosResponse>({
				endpoint: '/x/space/wbi/arc/search',
				params: encodedParams,
				signal,
			})
		})
	}

	/**
	 * 获取 UP 主空间中的公开视频合集和系列目录。
	 */
	getUserSpaceCollections({
		mid,
		pageNumber,
		pageSize = 20,
		signal,
	}: {
		mid: number
		pageNumber: number
		pageSize?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliSpaceCollectionsResponse, BilibiliApiError> {
		const params = getWbiEncodedParams({
			mid: mid.toString(),
			page_num: pageNumber.toString(),
			page_size: pageSize.toString(),
			web_location: '333.999',
		})

		return params.andThen((encodedParams) => {
			return this.client.get<BilibiliSpaceCollectionsResponse>({
				endpoint: '/x/polymer/web-space/seasons_series_list',
				params: encodedParams,
				signal,
			})
		})
	}

	/**
	 * 获取评论区列表
	 * @param bvid 视频 BV 号
	 * @param next 加载游标，第一页为 0
	 * @param mode 排序方式 3: 热度, 2: 时间
	 */
	getComments({
		bvid,
		next,
		mode = 3,
		signal,
	}: {
		bvid: string
		next: number
		mode?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliCommentsResponse, BilibiliApiError> {
		const avid = bv2av(bvid)

		return this.client.get<BilibiliCommentsResponse>({
			endpoint: '/x/v2/reply/main',
			params: {
				oid: String(avid),
				type: '1', // 1 for video
				mode: String(mode),
				next: String(next),
				plat: '1',
			},
			signal,
		})
	}

	/**
	 * 获取楼中楼（子评论）列表
	 * @param bvid 视频 BV 号
	 * @param rpid 根评论 ID
	 * @param pn 页码，从 1 开始
	 */
	getReplyComments({
		bvid,
		rpid,
		pn,
		signal,
	}: {
		bvid: string
		rpid: number
		pn: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliReplyCommentsResponse, BilibiliApiError> {
		const avid = bv2av(bvid)

		return this.client.get<BilibiliReplyCommentsResponse>({
			endpoint: '/x/v2/reply/reply',
			params: {
				oid: String(avid),
				type: '1',
				root: String(rpid),
				pn: String(pn),
				ps: '20',
			},
			signal,
		})
	}

	/**
	 * 点赞/取消点赞评论
	 * @param bvid 视频 BV 号
	 * @param rpid 评论 ID
	 * @param action 1: 点赞, 0: 取消点赞
	 */
	likeComment({
		bvid,
		rpid,
		action,
	}: {
		bvid: string
		rpid: number
		action: 0 | 1
	}): ResultAsync<0, BilibiliApiError> {
		const avid = bv2av(bvid)

		return this.client.postWithCsrf<0>({
			endpoint: '/x/v2/reply/action',
			payload: {
				oid: String(avid),
				type: '1',
				rpid: String(rpid),
				action: String(action),
			},
		})
	}

	/**
	 * 申请登录二维码
	 */
	getLoginQrCode(): ResultAsync<
		{ url: string; qrcode_key: string },
		BilibiliApiError
	> {
		return this.client.get<{ url: string; qrcode_key: string }>({
			endpoint: '',
			fullUrl:
				'https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
		})
	}

	/**
	 * 轮询二维码登录状态接口
	 */
	pollQrCodeLoginStatus({
		qrcodeKey,
	}: {
		qrcodeKey: string
	}): ResultAsync<
		{ status: BilibiliQrCodeLoginStatus; cookies: string },
		BilibiliApiError
	> {
		const reqFunction = async () => {
			const response = await fetch(
				`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${qrcodeKey}`,
				{
					method: 'GET',
					headers: {
						'User-Agent':
							'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BiliApp/6.66.0',
					},
				},
			)

			if (!response.ok) {
				throw new BilibiliApiError({
					message: `请求 bilibili API 失败: ${response.status} ${response.statusText}`,
					msgCode: response.status,
					type: 'RequestFailed',
				})
			}

			const data = (await response.json()) as {
				data: { code: BilibiliQrCodeLoginStatus }
				code: number
			}

			if (data.code !== 0) {
				throw new BilibiliApiError({
					message: `获取二维码登录状态失败: ${data.code}`,
					msgCode: data.code,
					rawData: data,
					type: 'ResponseFailed',
				})
			}

			const code = data.data.code

			if (code !== BilibiliQrCodeLoginStatus.QRCODE_LOGIN_STATUS_SUCCESS) {
				return {
					status: code,
					cookies: '',
				}
			}

			const combinedCookieHeader = response.headers.get('Set-Cookie')

			if (!combinedCookieHeader) {
				throw new BilibiliApiError({
					message: '未获取到 Set-Cookie 头信息',
					msgCode: 0,
					rawData: null,
					type: 'ResponseFailed',
				})
			}

			return {
				status: BilibiliQrCodeLoginStatus.QRCODE_LOGIN_STATUS_SUCCESS,
				cookies: combinedCookieHeader,
			}
		}

		return ResultAsync.fromPromise(reqFunction(), (error) => {
			if (error instanceof BilibiliApiError) {
				return error
			}

			return new BilibiliApiError({
				message: error instanceof Error ? error.message : String(error),
				msgCode: 0,
				rawData: null,
				type: 'ResponseFailed',
			})
		})
	}

	/**
	 * 获取 b23.tv 短链接的解析后结果
	 */
	getB23ResolvedUrl({
		b23Url,
	}: {
		b23Url: string
	}): ResultAsync<string, BilibiliApiError> {
		return ResultAsync.fromPromise(
			fetch(b23Url, {
				headers: {
					'User-Agent':
						'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BiliApp/6.66.0',
				},
			}),
			(e) =>
				new BilibiliApiError({
					message: (e as Error).message,
					type: 'RequestFailed',
				}),
		).andThen((response) => {
			if (!response.ok) {
				return errAsync(
					new BilibiliApiError({
						message: `请求 b23.tv 短链接失败: ${response.status} ${response.statusText}`,
						msgCode: response.status,
						type: 'RequestFailed',
					}),
				)
			}

			const responseUrl = response.url // react native 不支持 redirect: 'manual'，所以在这里直接获取最终跳转到的 URL

			return ResultAsync.fromPromise(
				response.text(),
				() =>
					new BilibiliApiError({
						message: '解析响应体失败',
						type: 'ResponseFailed',
					}),
			).andThen((html) => {
				// 提取 canonical URL，目前的 b23.tv 可能不重定向直接返回 HTML
				const match = html.match(
					/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i,
				)

				if (match && match[1]) {
					return okAsync(match[1])
				}

				// 兜底：如果 HTML 里面没找到 canonical link，可以 fallback 到 response.url
				// response.url 在以前的行为（302 重定向）中会变成最终 URL
				if (!responseUrl || responseUrl.includes('b23.tv')) {
					return errAsync(
						new BilibiliApiError({
							message: '未获取到 b23.tv 短链接的解析结果',
							msgCode: 0,
							rawData: null,
							type: 'ResponseFailed',
						}),
					)
				}

				return okAsync(responseUrl)
			})
		})
	}

	/**
	 * 检查视频是否已经点赞
	 * （文档中说该接口实际查询的是 **近期** 是否被点赞）
	 */
	checkVideoIsThumbUp({
		bvid,
		signal,
	}: {
		bvid: string
		signal?: AbortSignal
	}): ResultAsync<0 | 1, BilibiliApiError> {
		return this.client.get<0 | 1>({
			endpoint: '/x/web-interface/archive/has/like',
			params: {
				bvid,
			},
			signal,
		})
	}

	/**
	 * 给视频点赞或取消点赞
	 * @returns 对于重复点赞的错误一律当作成功返回。
	 */
	thumbUpVideo({
		bvid,
		like,
	}: {
		bvid: string
		like: boolean
	}): ResultAsync<0, BilibiliApiError> {
		const data = {
			bvid,
			like: like ? '1' : '2',
		}

		return this.client
			.postWithCsrf<undefined>({
				endpoint: '/x/web-interface/archive/like',
				payload: data,
			})
			.andThen(() => {
				return okAsync(0 as const)
			})
			.orElse((err) => {
				switch (err.data.msgCode) {
					case 65006:
						// 重复点赞
						return okAsync(0 as const)
					default:
						return errAsync(err)
				}
			})
	}

	/**
	 * web 播放器信息
	 */
	getWebPlayerInfo({
		bvid,
		cid,
		signal,
	}: {
		bvid: string
		cid: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliWebPlayerInfo, BilibiliApiError> {
		const params = getWbiEncodedParams({
			bvid,
			cid: String(cid),
		})

		return params.andThen((encodedParams) => {
			return this.client.get<BilibiliWebPlayerInfo>({
				endpoint: '/x/player/wbi/v2',
				params: encodedParams,
				signal,
			})
		})
	}

	/** Subtitle files are raw JSON, without the API's code/data envelope. */
	getSubtitle({
		url,
		signal,
	}: {
		url: string
		signal?: AbortSignal
	}): ResultAsync<BilibiliSubtitleBody, BilibiliApiError> {
		return ResultAsync.fromPromise(
			(async () => {
				const target = new URL(url.startsWith('//') ? `https:${url}` : url)

				if (
					target.protocol !== 'https:' ||
					!['hdslb.com', 'bilibili.com'].some(
						(host) =>
							target.hostname === host || target.hostname.endsWith(`.${host}`),
					)
				) {
					throw new Error('无效的 B 站字幕地址')
				}

				const response = await fetch(target.href, {
					signal,
					credentials: 'omit',
					headers: {
						Referer: 'https://www.bilibili.com/',
						'User-Agent': BILIBILI_WEB_USER_AGENT,
					},
				})

				if (!response.ok) throw new Error(`字幕请求失败：${response.status}`)
				const data = (await response.json()) as BilibiliSubtitleBody

				if (!Array.isArray(data.body)) throw new Error('字幕格式无效')

				return data
			})(),
			(cause) =>
				new BilibiliApiError({
					message: cause instanceof Error ? cause.message : '字幕加载失败',
					type: 'RequestFailed',
					cause,
				}),
		)
	}

	/**
	 * 获取稍后再看视频列表
	 */
	getToViewVideoList({ signal }: { signal?: AbortSignal } = {}): ResultAsync<
		BilibiliToViewVideoList,
		BilibiliApiError
	> {
		return this.client.get<BilibiliToViewVideoList>({
			endpoint: '/x/v2/history/toview',
			signal,
		})
	}

	/**
	 * 删除稍后再看列表中的视频
	 * @param deleteAllViewed 如果为 true，则删除所有已播放的视频
	 * @param avid 要删除的视频 avid
	 * @returns 如果删除成功，返回 0，否则返回 1
	 */
	deleteToViewVideo({
		deleteAllViewed,
		avid,
	}: {
		deleteAllViewed?: boolean
		avid?: number
	} = {}): ResultAsync<undefined, BilibiliApiError> {
		if (deleteAllViewed && avid) {
			return errAsync(
				new BilibiliApiError({
					message: '只能指定一个值',
					type: 'InvalidArgument',
				}),
			)
		}

		if (!deleteAllViewed && !avid) {
			return errAsync(
				new BilibiliApiError({
					message: '你没提供任何参数',
					type: 'InvalidArgument',
				}),
			)
		}

		const data: Record<string, string> = {}

		if (deleteAllViewed) {
			data.viewed = 'true'
		} else if (avid) {
			data.aid = avid.toString()
		}

		return this.client.postWithCsrf<undefined>({
			endpoint: '/x/v2/history/toview/del',
			payload: data,
		})
	}

	/**
	 * 清除稍后再看列表中的所有视频
	 */
	clearToViewVideoList(): ResultAsync<undefined, BilibiliApiError> {
		return this.client.postWithCsrf<undefined>({
			endpoint: '/x/v2/history/toview/clear',
		})
	}

	/**
	 * 获取手机号登录所需的图形验证 token
	 */
	getPhoneLoginCaptchaToken(): ResultAsync<
		BilibiliCaptchaTokenData,
		BilibiliApiError
	> {
		const reqFunction = async () => {
			const response = await fetch(
				`https://passport.bilibili.com/x/passport-login/captcha?source=main_web&t=${Date.now()}`,
				{
					method: 'GET',
					headers: {
						'User-Agent': PASSPORT_UA,
						Referer: 'https://www.bilibili.com/',
					},
					// 手动管理 cookie，避免原生 cookie jar 干扰 passport 接口
					credentials: 'omit',
				},
			)

			if (!response.ok) {
				throw new BilibiliApiError({
					message: `获取验证码 token 失败: ${response.status} ${response.statusText}`,
					msgCode: response.status,
					type: 'RequestFailed',
				})
			}

			const data = (await response.json()) as {
				code: number
				message?: string
				data: BilibiliCaptchaTokenData
			}

			if (data.code !== 0) {
				throw new BilibiliApiError({
					message: `获取验证码 token 失败: ${data.message ?? data.code}`,
					msgCode: data.code,
					rawData: data,
					type: 'ResponseFailed',
				})
			}

			return data.data
		}

		return ResultAsync.fromPromise(reqFunction(), (error) => {
			if (error instanceof BilibiliApiError) return error

			return new BilibiliApiError({
				message: error instanceof Error ? error.message : String(error),
				msgCode: 0,
				rawData: null,
				type: 'ResponseFailed',
			})
		})
	}

	/**
	 * 发送手机短信验证码
	 * @param tel 手机号
	 * @param cid 国家代码（中国大陆为 86）
	 * @param token 图形验证 token
	 * @param challenge geetest challenge
	 * @param validate geetest validate
	 * @param seccode geetest seccode
	 */
	sendPhoneLoginSms({
		tel,
		cid,
		token,
		challenge,
		validate,
		seccode,
	}: {
		tel: string
		cid: string
		token: string
		challenge: string
		validate: string
		seccode: string
	}): ResultAsync<BilibiliSmsSendData, BilibiliApiError> {
		const reqFunction = async () => {
			const body = new URLSearchParams({
				cid,
				tel,
				source: 'main_mini_login',
				token,
				challenge,
				validate,
				seccode,
			}).toString()

			const response = await fetch(
				'https://passport.bilibili.com/x/passport-login/web/sms/send',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/x-www-form-urlencoded',
						'User-Agent': PASSPORT_UA,
						Referer: 'https://www.bilibili.com/',
						Origin: 'https://www.bilibili.com',
					},
					body,
					// 手动管理 cookie，避免原生 cookie jar 干扰 passport 接口
					credentials: 'omit',
				},
			)

			if (!response.ok) {
				throw new BilibiliApiError({
					message: `发送短信验证码失败: ${response.status} ${response.statusText}`,
					msgCode: response.status,
					type: 'RequestFailed',
				})
			}

			const data = (await response.json()) as {
				code: number
				message?: string
				data: BilibiliSmsSendData
			}

			if (data.code !== 0) {
				throw new BilibiliApiError({
					message: `发送短信验证码失败: ${data.message ?? data.code}`,
					msgCode: data.code,
					rawData: data,
					type: 'ResponseFailed',
				})
			}

			return data.data
		}

		return ResultAsync.fromPromise(reqFunction(), (error) => {
			if (error instanceof BilibiliApiError) return error

			return new BilibiliApiError({
				message: error instanceof Error ? error.message : String(error),
				msgCode: 0,
				rawData: null,
				type: 'ResponseFailed',
			})
		})
	}

	/**
	 * 使用短信验证码登录
	 * @param tel 手机号
	 * @param cid 国家代码（中国大陆为 86）
	 * @param code 短信验证码
	 * @param captchaKey 发送短信验证码时返回的 captcha_key
	 * @returns 返回 Set-Cookie 字符串
	 */
	loginWithPhoneSmsCode({
		tel,
		cid,
		code,
		captchaKey,
	}: {
		tel: string
		cid: string
		code: string
		captchaKey: string
	}): ResultAsync<string, BilibiliApiError> {
		const reqFunction = async () => {
			const body = new URLSearchParams({
				cid,
				tel,
				code,
				source: 'main_mini_login',
				captcha_key: captchaKey,
				keep: '1',
			}).toString()

			const response = await fetch(
				'https://passport.bilibili.com/x/passport-login/web/login/sms',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/x-www-form-urlencoded',
						'User-Agent': PASSPORT_UA,
						Referer: 'https://www.bilibili.com/',
						Origin: 'https://www.bilibili.com',
					},
					body,
					// 手动管理 cookie，避免原生 cookie jar 干扰 passport 接口
					credentials: 'omit',
				},
			)

			if (!response.ok) {
				throw new BilibiliApiError({
					message: `短信验证码登录失败: ${response.status} ${response.statusText}`,
					msgCode: response.status,
					type: 'RequestFailed',
					cause: undefined,
				})
			}

			const data = (await response.json()) as {
				code: number
				message?: string
				data: BilibiliSmsLoginData
			}

			if (data.code !== 0) {
				throw new BilibiliApiError({
					message: `短信验证码登录失败: ${data.message ?? data.code}`,
					msgCode: data.code,
					rawData: data,
					type: 'ResponseFailed',
				})
			}

			const combinedCookieHeader = response.headers.get('Set-Cookie')

			if (!combinedCookieHeader) {
				throw new BilibiliApiError({
					message: '登录成功但未获取到 Set-Cookie 头信息',
					msgCode: 0,
					rawData: null,
					type: 'ResponseFailed',
				})
			}

			return combinedCookieHeader
		}

		return ResultAsync.fromPromise(reqFunction(), (error) => {
			if (error instanceof BilibiliApiError) return error

			return new BilibiliApiError({
				message: error instanceof Error ? error.message : String(error),
				msgCode: 0,
				rawData: null,
				type: 'ResponseFailed',
			})
		})
	}

	/**
	 * 搜索装扮 / 收藏集
	 */
	searchGarbSkins({
		keyword,
		page = 1,
		pageSize = 5,
		signal,
	}: {
		keyword: string
		page?: number
		pageSize?: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliGarbSearchResponse, BilibiliApiError> {
		log.debug('theme.search.started', {
			'theme.keyword': keyword,
			'theme.page': page,
			'theme.page_size': pageSize,
		})

		return this.client.get<BilibiliGarbSearchResponse>({
			endpoint: '/x/garb/v2/mall/home/search',
			params: {
				key_word: keyword,
				pn: String(page),
				ps: String(pageSize),
			},
			signal,
		})
	}

	/**
	 * 获取收藏集资产包（卡牌 + 奖励列表）
	 */
	fetchGarbAssetBag({
		actId,
		lotteryId,
		signal,
	}: {
		actId: number
		lotteryId: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliGarbAssetBagResponse, BilibiliApiError> {
		return this.client.get<BilibiliGarbAssetBagResponse>({
			endpoint: '/x/vas/dlc_act/asset_bag',
			params: {
				act_id: String(actId),
				lottery_id: String(lotteryId),
			},
			signal,
		})
	}

	/**
	 * 获取主题装扮详情（一次返回所有组件）
	 */
	fetchGarbSuitDetail({
		itemId,
		signal,
	}: {
		itemId: number
		signal?: AbortSignal
	}): ResultAsync<BilibiliGarbSuitDetailResponse, BilibiliApiError> {
		return this.client.get<BilibiliGarbSuitDetailResponse>({
			endpoint: '/x/garb/v2/mall/suit/detail',
			params: { item_id: String(itemId) },
			signal,
		})
	}

	/**
	 * 获取组件详情（benefit）
	 */
	fetchGarbBenefit({
		itemId,
		signal,
	}: {
		itemId: number | string
		signal?: AbortSignal
	}): ResultAsync<BilibiliGarbBenefitResponse | null, BilibiliApiError> {
		// 组件已下架或不对当前用户开放时，接口返回成功但 data 为 null
		return this.client.get<BilibiliGarbBenefitResponse | null>({
			endpoint: '/x/garb/v2/user/suit/benefit',
			params: {
				item_id: String(itemId),
				part: 'emoji_package',
			},
			signal,
		})
	}
}

export const bilibiliApi = new BilibiliApi()
