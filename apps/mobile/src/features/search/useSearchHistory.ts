import { useCallback } from 'react'
import { useMMKVObject } from 'react-native-mmkv'

import { toastAndLogError } from '@/utils/error-handling'

export const SEARCH_HISTORY_KEY = 'bilibili_search_history'
export const MAX_SEARCH_HISTORY = 10

export interface SearchHistoryItem {
	id: string
	text: string
	timestamp: number
}

/**
 * 搜索历史的读写逻辑。首页和搜索结果页共用，保证在结果页修改关键词后
 * 也会写回同一份历史记录。
 */
export function useSearchHistory() {
	const [searchHistory, setSearchHistory] =
		useMMKVObject<SearchHistoryItem[]>(SEARCH_HISTORY_KEY)

	const updateSearchHistory = useCallback(
		(updater: (current: SearchHistoryItem[]) => SearchHistoryItem[]) => {
			try {
				setSearchHistory((current) => updater(current ?? []))
			} catch (error) {
				toastAndLogError('保存搜索历史失败', error, 'UI.Search')
			}
		},
		[setSearchHistory],
	)

	const addSearchHistory = useCallback(
		(rawQuery: string) => {
			const query = rawQuery.trim()

			if (!query) return

			const newItem: SearchHistoryItem = {
				id: `history_${Date.now()}`,
				text: query,
				timestamp: Date.now(),
			}

			const lowerQuery = query.toLowerCase()

			updateSearchHistory((currentHistory) =>
				[
					newItem,
					...currentHistory.filter(
						(item) => item.text.toLowerCase() !== lowerQuery,
					),
				].slice(0, MAX_SEARCH_HISTORY),
			)
		},
		[updateSearchHistory],
	)

	const clearSearchHistory = useCallback(() => {
		updateSearchHistory(() => [])
	}, [updateSearchHistory])

	const removeSearchHistoryItem = useCallback(
		(id: string) => {
			updateSearchHistory((currentHistory) =>
				currentHistory.filter((item) => item.id !== id),
			)
		},
		[updateSearchHistory],
	)

	return {
		searchHistory,
		addSearchHistory,
		clearSearchHistory,
		removeSearchHistoryItem,
	}
}
