import * as FileSystem from 'expo-file-system'
import * as Sharing from 'expo-sharing'

import { flushLogs } from '@/utils/log'

/**
 * 通过系统分享面板分享今日的运行日志
 * @returns 今天还没有日志文件时返回 false
 */
export async function shareTodayLogFile(): Promise<boolean> {
	await flushLogs()
	const d = new Date()
	const dateString = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`

	const file = new FileSystem.File(
		FileSystem.Paths.document,
		'logs',
		`${dateString}.log`,
	)

	if (!file.exists) return false

	await Sharing.shareAsync(file.uri)

	return true
}
