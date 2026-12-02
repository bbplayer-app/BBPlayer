import { useState, useEffect } from 'react'

import { Orpheus } from '../ExpoOrpheusModule'

/**
 * 订阅原生播放/暂停变化，并返回当前是否正在播放。
 */
export function useIsPlaying() {
	const [isPlaying, setIsPlaying] = useState(false)

	useEffect(() => {
		let isMounted = true

		Orpheus.getIsPlaying()
			.then((val) => {
				if (isMounted) setIsPlaying(val)
			})
			.catch((e) => console.warn('获取播放状态失败', e))

		const sub = Orpheus.addListener('onIsPlayingChanged', (event) => {
			if (isMounted) setIsPlaying(event.status)
		})

		return () => {
			isMounted = false
			sub.remove()
		}
	}, [])

	return isPlaying
}
