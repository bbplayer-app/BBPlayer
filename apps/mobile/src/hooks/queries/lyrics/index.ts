import { useCallback, useMemo, useRef, useState } from 'react'

import {
	tracedQueryOptions,
	useTracedQueries,
	useTracedQuery,
} from '@/hooks/utils/useTracedQuery'
import { kugouApi } from '@/lib/api/kugou/api'
import { neteaseApi } from '@/lib/api/netease/api'
import { qqMusicApi } from '@/lib/api/qqmusic/api'
import lyricService from '@/lib/services/lyricService'
import type { Track } from '@/types/core/media'
import type { LyricFileData } from '@/types/player/lyrics'
import { withTimeoutSignal } from '@/utils/abort'
import log from '@/utils/log'

import { lyricsQueryKeys } from './keys'

export { lyricsQueryKeys }

const SEARCH_TIMEOUT_MS = 8_000

// 搜索结果短时间内不会变化：避免每次打开弹窗都重新打三家 API
const SEARCH_STALE_TIME_MS = 60_000

type LyricSearchProvider = 'netease' | 'qqmusic' | 'kugou'

const logger = log.extend('Queries.Lyrics')

const logSearchFailure = (provider: LyricSearchProvider, error: Error) => {
	logger.warning('lyrics.search.failed', { 'lyrics.provider': provider }, error)
}

export const useSmartFetchLyrics = (enable: boolean, track?: Track) => {
	const enabled = !!track && enable

	// oxlint-disable-next-line @tanstack/query/exhaustive-deps -- 同一 uniqueKey 的歌词是唯一缓存实体，track 仅供缓存未命中时获取歌词。
	return useTracedQuery({
		span: { name: 'lyrics.get' },
		// 缓存以曲目唯一标识为准，保证编辑、清除和偏移量调整写入的
		// lyricsQueryKeys.smartFetchLyrics(uniqueKey) 能立即更新当前歌词页。
		queryKey: lyricsQueryKeys.smartFetchLyrics(track?.uniqueKey),
		queryFn: async ({ span }) => {
			const result = await lyricService.smartFetchLyrics(track!, span)

			if (result.isErr()) {
				if (result.error.type === 'LyricNotFound') {
					return {
						id: track!.uniqueKey,
						updateTime: Date.now(),
						lrc: undefined,
						tlyric: undefined,
						romalrc: undefined,
						errorMessage: result.error.message,
						misc: undefined,
					} satisfies LyricFileData
				}

				throw result.error
			}

			// manualSkip: 用户已手动跳过该曲目的歌词获取
			if (result.value.manualSkip) {
				return {
					id: track!.uniqueKey,
					updateTime: result.value.updateTime,
					lrc: undefined,
					tlyric: undefined,
					romalrc: undefined,
					manualSkip: true,
					errorMessage: '已跳过歌词获取，但你可以重新搜索或编辑歌词',
					misc: undefined,
				} satisfies LyricFileData
			}

			return result.value
		},
		enabled,
		staleTime: 0,
		networkMode: 'always',
	})
}

export const useManualSearchLyrics = (
	uniqueKey?: string,
	initialQuery?: string,
) => {
	// 预填的关键词要在弹窗打开时立即生效：只填进输入框而不搜索，用户会看到
	// 一个「没有找到匹配的歌词」的假结果（其实一次请求都没发出）。
	const initialSearchQuery = initialQuery?.trim() || undefined

	const [searchQuery, setSearchQuery] = useState<string | undefined>(
		initialSearchQuery,
	)

	const searchQueryRef = useRef<string | undefined>(initialSearchQuery)

	const queries = useTracedQueries({
		queries: [
			tracedQueryOptions({
				span: {
					name: 'lyrics.search',
					attributes: { 'bbplayer.lyrics.provider': 'netease' },
				},
				queryKey: lyricsQueryKeys.manualSearch(
					uniqueKey,
					`netease-${searchQuery}`,
				),
				queryFn: async ({ signal }) => {
					if (!searchQuery) return []

					const timeout = withTimeoutSignal(signal, SEARCH_TIMEOUT_MS)

					try {
						const res = await neteaseApi.search(
							{
								keywords: searchQuery,
								limit: 20,
							},
							timeout.signal,
						)

						if (res.isOk()) {
							return res.value
						}

						// 超时取消的是内部 controller，React Query 的 signal 并未 abort；
						// 这时抛超时原因，而不是 API 层包装后的通用错误。
						if (timeout.signal.aborted && !signal.aborted) {
							throw new Error('搜索请求超时')
						}

						// 换词/关闭弹窗导致的取消不算失败，避免日志被取消刷屏
						if (!signal.aborted) {
							logSearchFailure('netease', res.error)
						}

						throw res.error
					} finally {
						timeout.dispose()
					}
				},
				enabled: !!searchQuery,
				meta: { silent: true },
				networkMode: 'always',
				retry: 0,
				staleTime: SEARCH_STALE_TIME_MS,
			}),
			tracedQueryOptions({
				span: {
					name: 'lyrics.search',
					attributes: { 'bbplayer.lyrics.provider': 'qq' },
				},
				queryKey: lyricsQueryKeys.manualSearch(uniqueKey, `qq-${searchQuery}`),
				queryFn: async ({ signal }) => {
					if (!searchQuery) return []

					const timeout = withTimeoutSignal(signal, SEARCH_TIMEOUT_MS)

					try {
						const res = await qqMusicApi.search(searchQuery, 20, timeout.signal)

						if (res.isOk()) {
							return res.value
						}

						if (timeout.signal.aborted && !signal.aborted) {
							throw new Error('搜索请求超时')
						}

						if (!signal.aborted) {
							logSearchFailure('qqmusic', res.error)
						}

						throw res.error
					} finally {
						timeout.dispose()
					}
				},
				enabled: !!searchQuery,
				meta: { silent: true },
				networkMode: 'always',
				retry: 0,
				staleTime: SEARCH_STALE_TIME_MS,
			}),
			tracedQueryOptions({
				span: {
					name: 'lyrics.search',
					attributes: { 'bbplayer.lyrics.provider': 'kugou' },
				},
				queryKey: lyricsQueryKeys.manualSearch(
					uniqueKey,
					`kugou-${searchQuery}`,
				),
				queryFn: async ({ signal }) => {
					if (!searchQuery) return []

					const timeout = withTimeoutSignal(signal, SEARCH_TIMEOUT_MS)

					try {
						const res = await kugouApi.search(searchQuery, 20, timeout.signal)

						if (res.isOk()) {
							return res.value
						}

						if (timeout.signal.aborted && !signal.aborted) {
							throw new Error('搜索请求超时')
						}

						if (!signal.aborted) {
							logSearchFailure('kugou', res.error)
						}

						throw res.error
					} finally {
						timeout.dispose()
					}
				},
				enabled: !!searchQuery,
				meta: { silent: true },
				networkMode: 'always',
				retry: 0,
				staleTime: SEARCH_STALE_TIME_MS,
			}),
		],
	})

	const neteaseQuery = queries[0]
	const qqQuery = queries[1]
	const kugouQuery = queries[2]

	const neteaseData = neteaseQuery.data
	const qqData = qqQuery.data
	const kugouData = kugouQuery.data

	// 直接由三家 query 派生：来源陆续返回、重试、后台刷新都会自动反映到列表，
	// 不再维护「已处理来源」这种容易漏重置的中间状态。
	const results = useMemo(
		() => [...(neteaseData ?? []), ...(qqData ?? []), ...(kugouData ?? [])],
		[kugouData, neteaseData, qqData],
	)

	const triggerSearch = useCallback((rawQuery: string) => {
		const nextQuery = rawQuery.trim()

		// 空关键词或与当前关键词相同时保留现有结果：重复回车不应把列表清空。
		if (!nextQuery || nextQuery === searchQueryRef.current) return

		searchQueryRef.current = nextQuery
		setSearchQuery(nextQuery)
	}, [])

	const retryFailed = () => {
		// 只重试失败的来源，已成功的结果保持在列表里
		void Promise.allSettled(
			[neteaseQuery, qqQuery, kugouQuery].flatMap((query) =>
				query.isError ? [query.refetch()] : [],
			),
		)
	}

	const isSearching = queries.some((q) => q.isFetching)
	const hasSearched = searchQuery !== undefined

	// 三家都结束（成功或失败）才判定「没有找到」；重试期间 status 仍是 error，
	// 因此还要排除仍在 fetching 的请求，避免失败态与 loading 闪烁。
	const isSettled =
		hasSearched &&
		queries.every((q) => (q.isSuccess || q.isError) && !q.isFetching)

	const failedProviders = useMemo(() => {
		const failed: LyricSearchProvider[] = []

		if (neteaseQuery.isError) failed.push('netease')

		if (qqQuery.isError) failed.push('qqmusic')

		if (kugouQuery.isError) failed.push('kugou')

		return failed
	}, [kugouQuery.isError, neteaseQuery.isError, qqQuery.isError])

	return {
		search: triggerSearch,
		retryFailed,
		results,
		isSearching,
		hasSearched,
		isSettled,
		submittedQuery: searchQuery,
		failedProviders,
	}
}
