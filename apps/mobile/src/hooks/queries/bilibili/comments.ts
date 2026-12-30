import {
	useTracedInfiniteQuery,
	useTracedQuery,
} from '@/hooks/utils/useTracedQuery'
import { bilibiliApi } from '@/lib/api/bilibili/api'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

export const commentQueryKeys = {
	all: ['bilibili', 'comments'] as const,
	results: (bvid: string, mode: number) =>
		[...commentQueryKeys.all, bvid, mode] as const,
	reply: (bvid: string, rpid: number) =>
		[...commentQueryKeys.all, 'reply', bvid, rpid] as const,
} as const

// Keep timeline discovery independent of the number of cached comment pages.
export function useTopComments(bvid: string) {
	return useTracedQuery({
		span: { name: 'bilibili.comment.top' },
		queryKey: [...commentQueryKeys.all, 'top', bvid],
		queryFn: ({ signal, span }) =>
			returnOrThrowAsync(
				bilibiliApi.withTrace(span).getComments({ bvid, next: 0, signal }),
			),
		staleTime: 5 * 60 * 1000,
	})
}

export function useComments(bvid: string, mode = 3) {
	return useTracedInfiniteQuery({
		span: { name: 'bilibili.comment.list' },
		queryKey: commentQueryKeys.results(bvid, mode),
		queryFn: async ({ pageParam, signal, span }) => {
			const res = await returnOrThrowAsync(
				bilibiliApi
					.withTrace(span)
					.getComments({ bvid, next: pageParam, mode, signal }),
			)

			return res
		},
		initialPageParam: 0,
		getNextPageParam: (lastPage) => {
			if (lastPage.cursor.is_end) return undefined

			return lastPage.cursor.next
		},
	})
}

export function useReplyComments(bvid: string, rpid: number) {
	return useTracedInfiniteQuery({
		span: { name: 'bilibili.comment.replies' },
		queryKey: commentQueryKeys.reply(bvid, rpid),
		queryFn: async ({ pageParam, signal, span }) => {
			const res = await returnOrThrowAsync(
				bilibiliApi
					.withTrace(span)
					.getReplyComments({ bvid, rpid, pn: pageParam, signal }),
			)

			return res
		},
		initialPageParam: 1,
		getNextPageParam: (lastPage) => {
			const totalPages = Math.ceil(lastPage.page.count / lastPage.page.size)

			if (lastPage.page.num >= totalPages) return undefined

			return lastPage.page.num + 1
		},
	})
}
