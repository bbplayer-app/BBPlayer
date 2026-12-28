import { batch } from '@legendapp/state'
import { useObserveEffect, useValue } from '@legendapp/state/react'
import { router, useIsFocused, useSegments } from 'expo-router'
import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { useAnimatedReaction } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'

import { usePlayerExpansion } from '@/features/player/PlayerExpansion'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import { usePlayerChaptersSheetStore } from '@/hooks/stores/usePlayerChaptersSheetStore'
import { usePlayerQueueSheetStore } from '@/hooks/stores/usePlayerQueueSheetStore'

// 透明路由只管理导航历史和返回事件，播放器视图由根布局持有。
export default function PlayerRoute() {
	const { progress, closing, origin$, active$, handleBackRef } =
		usePlayerExpansion()

	const isFocused = useIsFocused()
	const [isPreventingBack, setIsPreventingBack] = useState(true)
	// 透明弹窗仍以当前播放器为底图。进入 UP 主主页等普通路由时才收回全局浮层。
	const segments = useSegments()

	const presented = useValue(
		() => isFocused || (segments[0] === 'modal' && active$.get()),
	)

	const [entry] = useState(() => origin$.peek())
	const suspended = useRef(false)

	useLayoutEffect(() => {
		if (!presented) return
		active$.set(true)

		// 通知直达和从其他页面返回时没有手势驱动展开。
		if (!entry || suspended.current) {
			origin$.set(entry)
			progress.set(1)
		}

		return () => {
			suspended.current = true
			batch(() => {
				active$.set(false)
				origin$.set(null)
			})
			progress.set(0)
			closing.set(false)
		}
	}, [presented, entry, progress, closing, origin$, active$])

	useAnimatedReaction(
		() => isFocused && closing.value && progress.value === 0,
		(closed, previous) => {
			if (closed && !previous) scheduleOnRN(setIsPreventingBack, false)
		},
	)

	useObserveEffect(() => {
		if (
			playbackContextStore$.ready.get() &&
			!playbackContextStore$.context.sessionId.get()
		) {
			void usePlayerChaptersSheetStore.getState().close()
			void usePlayerQueueSheetStore.getState().close()
			setIsPreventingBack(false)
		}
	})

	useObserveEffect(() => {
		if (playbackContextStore$.context.mode.get() !== 'podcast')
			void usePlayerChaptersSheetStore.getState().close()
	})

	useEffect(() => {
		if (isFocused && !isPreventingBack) {
			if (router.canGoBack()) router.back()
			else router.replace('/')
		}
	}, [isPreventingBack, isFocused])

	usePreventRemove(
		isFocused && isPreventingBack && Platform.OS === 'android',
		() => {
			if (handleBackRef.current) handleBackRef.current()
			else setIsPreventingBack(false)
		},
	)

	return null
}
