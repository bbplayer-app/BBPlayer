import * as Clipboard from 'expo-clipboard'
import { Linking } from 'react-native'

import { alert } from '@/components/modals/AlertModal'
import { getDiagnosticId } from '@/lib/config/sentry'
import { appVersionText } from '@/utils/appVersion'
import { flatErrorMessage } from '@/utils/log'

import type { ErrorFallbackProps } from './AppErrorBoundary'

const ISSUES_URL = 'https://github.com/bbplayer-app/BBPlayer/issues/new'
const MAX_STACK_LINES = 15

type ErrorReportInput = Pick<
	ErrorFallbackProps,
	'error' | 'boundary' | 'route' | 'eventId' | 'componentStack'
>

function firstLines(text: string | undefined) {
	if (!text) return undefined

	return text.trim().split('\n').slice(0, MAX_STACK_LINES).join('\n')
}

export function buildErrorReport({
	error,
	boundary,
	route,
	eventId,
	componentStack,
}: ErrorReportInput) {
	const lines = [
		'BBPlayer 错误报告',
		`版本：${appVersionText}`,
		`位置：${boundary}${route ? `（${route}）` : ''}`,
		`错误：${flatErrorMessage(error)}`,
	]

	const diagnosticId = getDiagnosticId()

	if (diagnosticId) lines.push(`诊断 ID：${diagnosticId}`)

	if (eventId) lines.push(`Sentry 事件：${eventId}`)

	const stack = firstLines(error.stack)
	const components = firstLines(componentStack)

	if (stack) lines.push('', '堆栈：', stack)

	if (components) lines.push('', '组件栈：', components)

	return lines.join('\n')
}

/** 把错误报告复制到剪贴板，失败时返回 false */
export async function copyErrorReport(input: ErrorReportInput) {
	try {
		await Clipboard.setStringAsync(buildErrorReport(input))

		return true
	} catch {
		return false
	}
}

export function openIssuePage() {
	void Linking.openURL(ISSUES_URL)
}

/**
 * 页面级与区块级出错界面里的反馈入口：复制错误信息后用应用内的 alert 提示。
 *
 * 根部出错时 ModalHost 已经卸载，alert 显示不出来，RootErrorFallback 自己在界面上提示。
 */
export async function openErrorFeedback(input: ErrorReportInput) {
	if (!(await copyErrorReport(input))) {
		alert('复制失败', '没能把错误信息写入剪贴板', [{ text: '好' }])

		return
	}

	alert('已复制错误信息', '可以粘贴到 GitHub issue 里反馈给我们', [
		{ text: '好' },
		{
			text: '去 GitHub 反馈',
			onPress: openIssuePage,
			// 从弹窗里的错误卡片进来时原弹窗还开着，不能等所有弹窗关闭后才跳转
			afterModalHostClosed: false,
		},
	])
}
