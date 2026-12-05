import { lyricsQueryKeys } from '@/hooks/queries/lyrics'
import { useTracedMutation } from '@/hooks/utils/useTracedQuery'
import { queryClient } from '@/lib/config/queryClient'
import lyricService from '@/lib/services/lyricService'
import type { LyricSearchResult } from '@/types/player/lyrics'
import log from '@/utils/log'
import toast from '@/utils/toast'

const logger = log.extend('Lyrics.Fetch')

export const useFetchLyrics = () => {
	return useTracedMutation({
		span: { name: 'lyrics.fetch' },
		mutationKey: ['lyrics', 'fetchLyrics'],
		// 离线时也要真正发一次请求并失败，否则 mutation 会被挂起，
		// 用户点了结果只会看到列表一直锁着，既没有提示也没有结果。
		networkMode: 'always',
		mutationFn: async (
			{
				uniqueKey,
				item,
			}: {
				uniqueKey: string
				item: LyricSearchResult[0]
			},
			{ span },
		) => {
			const result = await lyricService.fetchLyrics(item, uniqueKey, span)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: (_, { uniqueKey }) => {
			toast.show('歌词获取成功')
			void queryClient.invalidateQueries({
				queryKey: lyricsQueryKeys.smartFetchLyrics(uniqueKey),
			})
		},
		onError: (error) => {
			// 原生请求异常的 message 会带整段 Java 堆栈，直接塞进 toast 会盖住弹窗；
			// 界面只给用户一句结论，完整错误留给日志。
			toast.error('歌词获取失败', {
				description: '请检查网络或换一个来源重试',
				duration: 4000,
			})
			logger.error(
				'ui.operation.failed',
				{ 'operation.message': '歌词获取失败' },
				error,
			)
		},
	})
}
