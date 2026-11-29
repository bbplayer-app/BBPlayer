import {
	PlaybackState,
	useIsPlaying,
	usePlaybackState,
} from '@bbplayer/orpheus'
import { useEffect, useState } from 'react'

// seek、切歌以及音频输出短暂卡顿时，播放器会进入 BUFFERING 几十毫秒再回到 READY，
// isPlaying 也会跟着短暂变成 false。按钮直接跟着这些状态走就会闪，所以这两种变化都延后显示。
const PAUSE_DELAY_MS = 200
const BUFFERING_DELAY_MS = 300

/**
 * 供播放/暂停按钮显示用的播放状态：开始播放立即显示，暂停和缓冲要持续一小段时间才显示。
 */
export default function useStablePlaybackIndicator() {
	const isPlaying = useIsPlaying()
	const state = usePlaybackState()
	const [stableIsPlaying, setStableIsPlaying] = useState(isPlaying)
	const [isBuffering, setIsBuffering] = useState(false)

	useEffect(() => {
		if (isPlaying) {
			setStableIsPlaying(true)

			return
		}

		const timer = setTimeout(() => setStableIsPlaying(false), PAUSE_DELAY_MS)

		return () => clearTimeout(timer)
	}, [isPlaying])

	useEffect(() => {
		if (state !== PlaybackState.BUFFERING) {
			setIsBuffering(false)

			return
		}

		const timer = setTimeout(() => setIsBuffering(true), BUFFERING_DELAY_MS)

		return () => clearTimeout(timer)
	}, [state])

	// setIsPlaying 用于点击按钮后先乐观地切换图标，不等原生事件
	return {
		isPlaying: stableIsPlaying,
		isBuffering,
		setIsPlaying: setStableIsPlaying,
	}
}
