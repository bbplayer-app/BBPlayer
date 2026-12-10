import { useEffect, useState } from 'react'
import { Platform } from 'react-native'

import { Orpheus, type TransitionInfo } from '../ExpoOrpheusModule'

const IDLE: TransitionInfo = { phase: 'idle' }

/** 仅 Android：当前这首结尾的过渡计划与进度，其他平台恒为 idle */
export function useTransitionInfo(): TransitionInfo {
	const [info, setInfo] = useState<TransitionInfo>(IDLE)

	useEffect(() => {
		if (Platform.OS !== 'android') return
		let cancelled = false

		const subscription = Orpheus.addListener('onTransitionChanged', (event) => {
			cancelled = true
			setInfo(event)
		})

		Orpheus.getTransitionInfo()
			.then((event) => {
				if (!cancelled) setInfo(event)
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
			subscription.remove()
		}
	}, [])

	return info
}
