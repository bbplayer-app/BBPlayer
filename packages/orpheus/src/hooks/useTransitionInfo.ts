import { useEffect, useState } from 'react'
import { AppState, Platform } from 'react-native'

import { Orpheus, type TransitionInfo } from '../ExpoOrpheusModule'

const IDLE: TransitionInfo = { phase: 'idle' }

function mergeTransitionInfo(
	prev: TransitionInfo,
	next: TransitionInfo,
): TransitionInfo {
	if (!prev.plan || !next.plan) return next

	if (prev.fromId !== next.fromId || prev.toId !== next.toId) return next

	// 原生每次发事件都会重新序列化 plan/包络，但同一个过渡计划在各阶段不会变。
	// 复用旧引用，图表的 useMemo 才不会在 armed/mixing/done 时重算整张路径。
	if (JSON.stringify(prev.plan) !== JSON.stringify(next.plan)) return next

	return {
		...next,
		plan: prev.plan,
		tail: prev.tail && next.tail ? prev.tail : next.tail,
		head: prev.head && next.head ? prev.head : next.head,
		tailBeats:
			prev.tailBeats && next.tailBeats ? prev.tailBeats : next.tailBeats,
		headBeats:
			prev.headBeats && next.headBeats ? prev.headBeats : next.headBeats,
	}
}

/** 仅 Android：当前这首结尾的过渡计划与进度，其他平台恒为 idle */
export function useTransitionInfo(): TransitionInfo {
	const [info, setInfo] = useState<TransitionInfo>(IDLE)

	useEffect(() => {
		if (Platform.OS !== 'android') return
		let cancelled = false
		let live = false

		const subscription = Orpheus.addListener('onTransitionChanged', (event) => {
			live = true
			setInfo((prev) => mergeTransitionInfo(prev, event))
		})

		const refresh = () => {
			live = false
			Orpheus.getTransitionInfo()
				.then((event) => {
					// 事件先到时以事件为准，别让慢半拍的快照把新状态盖回去
					if (cancelled || live) return

					// done 会一直留在服务里；重新订阅时读到的是上一次过渡的旧结果，
					// 没有对应的现场事件就不该在界面上再闪一次“已完成”。
					if (event.phase === 'done') return
					setInfo((prev) => mergeTransitionInfo(prev, event))
				})
				.catch(() => undefined)
		}

		refresh()

		// 回到前台时主动取一次：后台期间发的事件可能要排在一堆积压的更新后面才轮到
		const appState = AppState.addEventListener('change', (state) => {
			if (state === 'active') refresh()
		})

		return () => {
			cancelled = true
			subscription.remove()
			appState.remove()
		}
	}, [])

	return info
}
