import type { LegendListRef } from '@legendapp/list/react-native'
import { useNavigation } from 'expo-router'
import type { NativeStackNavigationProp } from 'expo-router/native-stack'
import type { ParamListBase } from 'expo-router/react-navigation'
import { useCallback, useEffect, useRef } from 'react'
import { Platform } from 'react-native'

import useAppStore from '@/hooks/stores/useAppStore'
import {
	NOW_PLAYING_BAR_HEIGHT,
	NOW_PLAYING_BAR_MARGIN,
} from '@/theme/dimensions'

export function usePlaylistReturnTarget(haveTrack: boolean) {
	const listRef = useRef<LegendListRef>(null)
	const openedPlaylist = useRef<number | string | null>(null)
	const stack = useNavigation<NativeStackNavigationProp<ParamListBase>>('/')
	const barStyle = useAppStore((state) => state.settings.nowPlayingBarStyle)

	const rememberPlaylist = useCallback((id: number | string) => {
		openedPlaylist.current = id
	}, [])

	// 共享元素在根图层上移动。离开音乐库后，仅将被播放条挡住的行移到可见区域。
	useEffect(() => {
		return stack.addListener('transitionEnd', ({ data }) => {
			if (!data.closing) return

			const id = openedPlaylist.current

			openedPlaylist.current = null

			const list = listRef.current

			if (!haveTrack || !list || id === null) return

			const state = list.getState()
			const index = state.indexByKey(String(id))

			if (index === undefined) return

			const rowBottom = state.positionAtIndex(index) + state.sizeAtIndex(index)
			const docked = barStyle === 'bottom' && Platform.OS !== 'ios'

			const clearance =
				NOW_PLAYING_BAR_HEIGHT[barStyle] + (docked ? 0 : NOW_PLAYING_BAR_MARGIN)

			const offset = rowBottom - state.scrollLength + clearance

			if (offset > state.scroll)
				void list.scrollToOffset({ offset, animated: false })
		})
	}, [stack, haveTrack, barStyle])

	return { listRef, rememberPlaylist }
}
