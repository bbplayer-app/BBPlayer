import { useEffect, useState } from 'react'
import { Platform } from 'react-native'

import { Orpheus } from '../ExpoOrpheusModule'

/**
 * 订阅原生均衡器变化，并返回当前是否启用；非 Android 平台恒为 false。
 * 拖动滑块时事件很密，这里只在开关真正变化时才更新状态，避免订阅方跟着重渲染。
 */
export function useEqualizerEnabled(): boolean {
	const isAndroid = Platform.OS === 'android'

	const [enabled, setEnabled] = useState(() =>
		isAndroid ? Orpheus.isEqualizerEnabled : false,
	)

	useEffect(() => {
		if (!isAndroid) return

		const sub = Orpheus.addListener('onEqualizerChanged', (event) => {
			// 同值时 React 会跳过渲染
			setEnabled(event.enabled)
		})

		return () => sub.remove()
	}, [isAndroid])

	return enabled
}
