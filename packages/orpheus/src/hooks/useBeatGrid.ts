import { useEffect, useState } from 'react'
import { Platform } from 'react-native'

import { Orpheus, type BeatGrid } from '../ExpoOrpheusModule'

/**
 * 仅 Android：当前这首的节拍网格。`active` 为 true 时原生端才会去分析当前这首的开头和结尾，
 * 不需要时传 false 以免多耗电。
 */
export function useBeatGrid(active: boolean): BeatGrid | null {
	const [grid, setGrid] = useState<BeatGrid | null>(null)

	useEffect(() => {
		if (Platform.OS !== 'android' || !active) return
		let cancelled = false

		const subscription = Orpheus.addListener('onBeatGridChanged', (event) => {
			cancelled = true
			setGrid(event)
		})

		Orpheus.setBeatGridActive(true)
			.then(() => Orpheus.getBeatGrid())
			.then((event) => {
				if (!cancelled) setGrid(event)
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
			subscription.remove()
			Orpheus.setBeatGridActive(false).catch(() => undefined)
		}
	}, [active])

	return active ? grid : null
}
