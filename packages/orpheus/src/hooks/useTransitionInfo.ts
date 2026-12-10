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
		let live = false

		const subscription = Orpheus.addListener('onTransitionChanged', (event) => {
			live = true
			setInfo(event)
		})

		Orpheus.getTransitionInfo()
			.then((event) => {
				// 事件先到时以事件为准，别让慢半拍的快照把新状态盖回去
				if (cancelled || live) return

				// done 会一直留在服务里；重新订阅时读到的是上一次过渡的旧结果，
				// 没有对应的现场事件就不该在界面上再闪一次“已完成”。
				if (event.phase === 'done') return
				setInfo(event)
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
			subscription.remove()
		}
	}, [])

	return info
}
