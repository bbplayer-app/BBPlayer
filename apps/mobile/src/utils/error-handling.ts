import { CustomError } from '@/lib/errors'

import log, { flatErrorMessage } from './log'
import { isNetworkError } from './network'
import toast from './toast'

/**
 * 将错误消息和错误堆栈信息显示在 toast 上，并将错误信息记录到日志中（用于最顶端的调用者消费错误）
 * @param error 原始错误对象
 * @param message 需要显示的信息
 * @param scope 日志作用域
 */
export function toastAndLogError(
	message: string,
	error: unknown,
	scope: string,
) {
	if (isNetworkError(error)) {
		// 离线 / 无联网权限：不展示底层错误细节，也不算 bug
		toast.error(`${message}：网络连接失败`, {
			description: '请检查网络连接，或确认应用已被允许使用网络',
			duration: 4000,
			// 同一时刻多个请求同时失败时只保留一个 toast
			id: 'network-error',
		})
		log
			.extend(scope)
			.warning(
				'ui.operation.network_error',
				{ 'operation.message': message },
				error,
			)

		return
	}

	if (error instanceof CustomError) {
		toast.error(`${message} -- ${error.type}`, {
			description: flatErrorMessage(error),
			duration: Number.POSITIVE_INFINITY,
		})
		// 末尾传入 error：Sentry Logs 会把它记成可筛选的 error.type / error.message 属性
		log
			.extend(scope)
			.error('ui.operation.failed', { 'operation.message': message }, error)
	} else if (error instanceof Error) {
		toast.error(message, {
			description: flatErrorMessage(error),
			duration: Number.POSITIVE_INFINITY,
		})
		log
			.extend(scope)
			.error('ui.operation.failed', { 'operation.message': message }, error)
	} else if (error === undefined) {
		toast.error(message, {
			duration: Number.POSITIVE_INFINITY,
		})
	} else {
		toast.error(message, {
			// oxlint-disable-next-line typescript/no-base-to-string
			description: String(error),
			duration: Number.POSITIVE_INFINITY,
		})
		log
			.extend(scope)
			.error('ui.operation.failed', { 'operation.message': message }, error)
	}
}
