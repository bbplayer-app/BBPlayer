import * as Updates from 'expo-updates'
import { useEffect } from 'react'

import { useModalStore } from '@/hooks/stores/useModalStore'
import { runAfterStartup } from '@/lib/performance'
import { checkForAppUpdate } from '@/lib/services/updateService'
import { storage } from '@/utils/mmkv'

export default function useCheckUpdate() {
	const open = useModalStore((state) => state.open)
	useEffect(() => {
		// 非官方构建不会启用 expo-updates，此时不检查安装包更新，
		// 免得 fork 用户被引导去下载官方 APK。
		if (__DEV__ || !Updates.isEnabled) {
			return
		}

		let isMounted = true

		const run = async () => {
			const skipped = storage.getString('skip_version') ?? ''
			const result = await checkForAppUpdate()

			if (!isMounted) return

			if (result.isErr()) return
			const { update } = result.value

			if (!update) return

			if (skipped && skipped === update.version) return

			if (update.forced) {
				open('UpdateApp', update, { dismissible: false })
			} else {
				open('UpdateApp', update, { dismissible: true })
			}
		}

		runAfterStartup(() => void run())

		return () => {
			isMounted = false
		}
	}, [open])
}
