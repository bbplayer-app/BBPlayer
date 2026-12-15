import { useCallback, useEffect, useRef, useState } from 'react'
import { useSharedValue, withTiming } from 'react-native-reanimated'

// 无操作多久后进入沉浸模式
const AUTO_HIDE_DELAY = 5000
const FADE_DURATION = 300

/**
 * 一段时间没有触摸后隐藏控件。`wake` 在每次触摸时调用：立即显示控件并重新计时。
 * `enabled` 为 false 时控件始终显示。
 */
export function useAutoHideControls(enabled: boolean) {
	const [hidden, setHidden] = useState(false)
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	// 计时器放在 ref 里，已显示时的触摸不会触发重渲染
	const wake = useCallback(() => {
		if (timerRef.current !== null) clearTimeout(timerRef.current)
		timerRef.current = null
		setHidden(false)

		if (!enabled) return

		timerRef.current = setTimeout(() => {
			timerRef.current = null
			setHidden(true)
		}, AUTO_HIDE_DELAY)
	}, [enabled])

	useEffect(() => {
		wake()

		return () => {
			if (timerRef.current !== null) clearTimeout(timerRef.current)
			timerRef.current = null
		}
	}, [wake])

	// 控件可见度，0 为完全隐藏，1 为完全显示，供各处做淡入淡出
	const visibility = useSharedValue(1)

	useEffect(() => {
		visibility.set(withTiming(hidden ? 0 : 1, { duration: FADE_DURATION }))
	}, [hidden, visibility])

	return { hidden, wake, visibility }
}
