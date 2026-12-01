import { createContext, useCallback, useContext } from 'react'

import { displayTitle } from '@/lib/yearInReview/cleanTitle'

/** 歌名展示方式：clean 用清洗后的短标题，full 用视频原标题 */
export type TitleMode = 'clean' | 'full'

export const TitleModeContext = createContext<TitleMode>('clean')

/** 按封面页选的方式取歌名；full 模式下一律当作未清洗的长标题排版 */
export function useDisplayTitle() {
	const mode = useContext(TitleModeContext)

	return useCallback(
		(title: string) =>
			mode === 'full' ? { text: title, cleaned: false } : displayTitle(title),
		[mode],
	)
}
