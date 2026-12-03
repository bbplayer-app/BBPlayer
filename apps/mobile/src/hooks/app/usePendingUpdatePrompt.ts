import * as Updates from 'expo-updates'
import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'

import { expoDb } from '@/lib/db/db'
import log from '@/utils/log'
import toast from '@/utils/toast'

const logger = log.extend('usePendingUpdatePrompt')

async function restartToApplyUpdate() {
	try {
		expoDb.closeSync()
		await Updates.reloadAsync()
	} catch (error) {
		logger.error('update.ota.reload_failed', {}, error)
		toast.error('重启失败，请手动关闭应用后重新打开')
	}
}

/**
 * 热更新下载好以后提示用户重启生效，重启与否由用户决定，不会自动重载。
 * 每个更新只提示一次；下载完成时应用在后台的话，等回到前台再提示
 */
export default function usePendingUpdatePrompt() {
	const { isUpdatePending, downloadedUpdate } = Updates.useUpdates()
	const promptedUpdateIdRef = useRef<string | null>(null)

	useEffect(() => {
		if (__DEV__ || !isUpdatePending) return

		const updateId = downloadedUpdate?.updateId ?? 'unknown'

		const prompt = () => {
			if (promptedUpdateIdRef.current === updateId) return

			promptedUpdateIdRef.current = updateId
			logger.info('update.ota.reload_prompted', { 'update.id': updateId })
			toast.show('新版本已准备好', {
				description: '重启应用后生效',
				duration: Infinity,
				action: {
					label: '重启',
					onClick: () => void restartToApplyUpdate(),
				},
			})
		}

		if (AppState.currentState === 'active') {
			prompt()

			return
		}

		const subscription = AppState.addEventListener('change', (state) => {
			if (state === 'active') prompt()
		})

		return () => subscription.remove()
	}, [isUpdatePending, downloadedUpdate])
}
