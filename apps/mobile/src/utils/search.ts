import { useRouter } from 'expo-router'

import { bilibiliApi } from '@/lib/api/bilibili/api'
import { av2bv } from '@/lib/api/bilibili/utils'

import { toastAndLogError } from './error-handling'
import log from './log'
import toast from './toast'

const logger = log.extend('Utils.Search')

type Router = ReturnType<typeof useRouter>

const BV_REGEX = /(?<![A-Za-z0-9])(bv[0-9A-Za-z]{10})(?![A-Za-z0-9])/i
const AV_REGEX = /(?<![A-Za-z0-9])av(\d+)(?![A-Za-z0-9])/i
const SPACE_REGEX = /^\/space\/(\d+)(?:\/|$)/i

const cleanUrl = (s: string) => s.replace(/[),.;!?，。！？）]+$/, '')

const ensureProtocol = (s: string) =>
	/^https?:\/\//i.test(s) ? s : 'https://' + s

const removeBilibiliShareTrashContents = (s: string) => {
	const i = s.search(/https?:\/\//i)

	return i >= 0 ? s.slice(i) : s
}

export type SearchStrategy =
	| { type: 'BVID'; bvid: string }
	| { type: 'FAVORITE'; id: string }
	| { type: 'COLLECTION'; id: string }
	| { type: 'SERIES'; id: string }
	| { type: 'SEARCH'; query: string }
	| { type: 'INVALID_URL_NO_CTYPE' }
	| { type: 'B23_RESOLVE_ERROR'; query: string; error: Error }
	| { type: 'B23_NO_BVID_ERROR'; query: string; resolvedUrl: string }
	| { type: 'AV_PARSE_ERROR'; query: string }
	| { type: 'UPLOADER'; mid: string } // 新增策略：作者/空间 mid

/**
 * （伪）OmniBox，用于根据用户输入内容匹配对应的入口
 * @param raw 用户输入的内容
 * @returns 匹配到的策略
 */
export async function matchSearchStrategies(
	raw: string,
): Promise<SearchStrategy> {
	const query = raw.trim()

	const parseUrlToStrategy = (urlObj: URL): SearchStrategy | null => {
		// 1) 处理 ctype+fid（收藏夹/合集）
		const ctype = urlObj.searchParams.get('ctype')
		const fid = urlObj.searchParams.get('fid')

		if (ctype && fid) {
			if (ctype === '21') {
				logger.debug('search.url.favorite_matched', { 'search.fid': fid })

				return { type: 'COLLECTION', id: fid }
			} else if (ctype === '11') {
				logger.debug('search.url.favorite_matched', { 'search.fid': fid })

				return { type: 'FAVORITE', id: fid }
			}
		} else if (fid && !ctype) {
			logger.debug('search.url.favorite_defaulted', { 'search.fid': fid })

			return { type: 'FAVORITE', id: fid }
		}

		// 系列链接必须保留 type=series；普通 lists 链接是合集。
		if (urlObj.hostname === 'space.bilibili.com') {
			const sliced = urlObj.pathname.split('/').filter(Boolean)
			const mid = sliced.shift()

			if (mid) {
				if (sliced[0] === 'lists') {
					const collectionId = sliced[1]

					if (!collectionId) {
						logger.debug('search.url.uploader_matched', { 'search.mid': mid })

						return { type: 'UPLOADER', mid }
					}

					logger.debug('search.url.collection_matched', {
						'search.collection_id': collectionId,
					})

					if (!/^\d+$/.test(collectionId)) return null

					return urlObj.searchParams.get('type') === 'series'
						? { type: 'SERIES', id: collectionId }
						: { type: 'COLLECTION', id: collectionId }
				}

				logger.debug('search.url.uploader_matched', { 'search.mid': mid })

				return { type: 'UPLOADER', mid }
			}
		}

		// 2) 提取 mid（个人空间、作者页）—— /space/<mid> | space.bilibili.com/<mid>
		const pathname = urlObj.pathname || ''
		const spaceMatch = SPACE_REGEX.exec(pathname)

		if (spaceMatch) {
			const mid = spaceMatch[1]
			logger.debug('search.url.uploader_matched', { 'search.mid': mid })

			return { type: 'UPLOADER', mid }
		}

		// 3) 如果 URL 上包含 BV/AV，直接提取
		// BV 号区分大小写，不能从 href 里取：URL 会把主机名转成小写。直接输入的 BV 号补上协议后
		// 会被当成主机名，这里就取不到，交给后面按原文提取
		const bvidInUrl = BV_REGEX.exec(
			urlObj.pathname + urlObj.search + urlObj.hash,
		)?.[1]

		if (bvidInUrl) {
			const bvid = 'BV' + bvidInUrl.slice(2)
			logger.debug('search.url.bvid_matched', { 'bilibili.bvid': bvid })

			return { type: 'BVID', bvid }
		}

		const mAV = AV_REGEX.exec(urlObj.href)

		if (mAV) {
			const avid = Number(mAV[1])

			if (Number.isFinite(avid) && avid > 0) {
				const bvid = av2bv(avid)
				logger.debug('search.url.avid_matched', {
					'search.avid': avid,
					'bilibili.bvid': bvid,
				})

				return { type: 'BVID', bvid }
			} else {
				logger.debug('search.url.avid_invalid', { 'search.href': urlObj.href })

				return { type: 'AV_PARSE_ERROR', query: urlObj.href }
			}
		}

		// 未识别为已知的主站 URL 类型
		return null
	}

	// 1. 处理 b23.tv 短链（解析后把解析结果当作完整 URL 再走一次完整解析）
	if (query) {
		try {
			const url = new URL(
				ensureProtocol(cleanUrl(removeBilibiliShareTrashContents(query))),
			)

			// 1.1 如果是 b23.tv 短链的话，去解析并把解析结果当作完整 URL 继续解析
			if (/(^|\.)b23\.tv$/i.test(url.hostname)) {
				const resolved = await bilibiliApi.getB23ResolvedUrl({
					b23Url: url.toString(),
				})

				if (resolved.isErr()) {
					logger.debug('search.short_url.resolve_failed', {
						'search.query': query,
					})

					return { type: 'B23_RESOLVE_ERROR', query, error: resolved.error }
				}

				try {
					const resolvedUrlObj = new URL(resolved.value)
					const parsed = parseUrlToStrategy(resolvedUrlObj)

					if (parsed) {
						logger.debug('search.short_url.resolved', {
							'search.original': url.toString(),
							'search.resolved': resolved.value,
							'search.strategy': parsed.type,
						})

						return parsed
					}
				} catch (_e) {
					// 继续后面检查一下 Bvid
				}

				const bvid = BV_REGEX.exec(resolved.value)?.[1]

				if (bvid) {
					const normalized = 'BV' + bvid.slice(2)
					logger.debug('search.short_url.bvid_matched', {
						'bilibili.bvid': normalized,
					})

					return { type: 'BVID', bvid: normalized }
				}

				logger.debug('search.short_url.unrecognized', {
					'search.original': url.toString(),
					'search.resolved': resolved.value,
				})

				return {
					type: 'B23_NO_BVID_ERROR',
					query,
					resolvedUrl: resolved.value,
				}
			}

			// 1.2 对于主站 url（用户直接粘贴的长链接），尝试解析为各种策略
			const fromUrl = parseUrlToStrategy(url)

			if (fromUrl) {
				logger.debug('search.url.matched', {
					'search.href': url.toString(),
					'search.strategy': fromUrl.type,
				})

				return fromUrl
			}

			// 如果没有返回（未识别的长链），继续走 BV/AV 检测或关键词搜索
		} catch {
			logger.debug('search.url.invalid', { 'search.query': query })
		}
	}

	// 2. 任意位置提取 BV
	const mBV = BV_REGEX.exec(query)

	if (mBV) {
		const bvid = 'BV' + mBV[1].slice(2)
		logger.debug('search.bvid.matched', { 'bilibili.bvid': bvid })

		return { type: 'BVID', bvid }
	}

	// 3. 任意位置提取 AV
	const mAV = AV_REGEX.exec(query)

	if (mAV) {
		const avid = Number(mAV[1])

		if (Number.isFinite(avid) && avid > 0) {
			const bvid = av2bv(avid)
			logger.debug('search.avid.matched', {
				'search.avid': avid,
				'bilibili.bvid': bvid,
			})

			return { type: 'BVID', bvid }
		} else {
			logger.debug('search.avid.invalid', { 'search.query': query })

			return { type: 'AV_PARSE_ERROR', query }
		}
	}

	// 4. 走关键词搜索
	logger.debug('search.keyword.selected', { 'search.query': query })

	return { type: 'SEARCH', query }
}

/**
 * 根据匹配到的策略进行导航
 * @param strategy 匹配到的策略
 * @param router expo-router 导航实例
 * @param options.replace 为 true 时，普通关键词搜索会替换当前页而不是压栈，
 * 用于在搜索结果页内直接修改关键词
 * @returns 0 表示匹配策略为 id/url 等，不需要添加到历史记录；1 表示为正常搜索，需要添加到历史记录
 */
export function navigateWithSearchStrategy(
	strategy: SearchStrategy,
	router: Router,
	options: { replace?: boolean } = {},
) {
	const navigateToSearchResults = (query: string) => {
		const href = {
			pathname: '/playlist/remote/search-result/global/[query]',
			params: { query },
		} as const

		if (options.replace) {
			router.replace(href)
		} else {
			router.navigate(href)
		}
	}

	switch (strategy.type) {
		case 'BVID':
			logger.debug('search.navigate.multi_page', {
				'bilibili.bvid': strategy.bvid,
			})
			router.navigate({
				pathname: '/playlist/remote/multipage/[bvid]',
				params: { bvid: strategy.bvid },
			})

			return 0
		case 'FAVORITE':
			logger.debug('search.navigate.favorite', { 'search.id': strategy.id })
			router.navigate({
				pathname: '/playlist/remote/favorite/[id]',
				params: { id: strategy.id },
			})

			return 0
		case 'COLLECTION':
			logger.debug('search.navigate.collection', { 'search.id': strategy.id })
			router.navigate({
				pathname: '/playlist/remote/collection/[id]',
				params: { id: strategy.id },
			})

			return 0
		case 'SERIES':
			router.navigate({
				pathname: '/playlist/remote/series/[id]',
				params: { id: strategy.id },
			})

			return 0
		case 'UPLOADER':
			logger.debug('search.navigate.uploader', { 'search.mid': strategy.mid })
			router.navigate({
				pathname: '/playlist/remote/uploader/[mid]',
				params: { mid: strategy.mid },
			})

			return 0
		case 'SEARCH':
			logger.debug('search.navigate.results', {
				'search.query': strategy.query,
			})
			navigateToSearchResults(strategy.query)

			return 1
		case 'INVALID_URL_NO_CTYPE':
			toast.error('链接中未找到 ctype 参数，你确定复制全了吗？')

			return 0
		case 'B23_RESOLVE_ERROR':
			toastAndLogError('解析 b23.tv 短链接失败', strategy.error, 'Utils.Search')
			navigateToSearchResults(strategy.query)

			return 1
		case 'B23_NO_BVID_ERROR':
			toastAndLogError(
				'未能从短链解析出已识别内容（BV/作者/收藏等）',
				new Error(strategy.resolvedUrl),
				'Utils.Search',
			)
			navigateToSearchResults(strategy.query)

			return 1
		case 'AV_PARSE_ERROR':
			toastAndLogError(
				'解析 avid 失败',
				new Error(strategy.query),
				'Utils.Search',
			)
			navigateToSearchResults(strategy.query)

			return 1
	}
}
