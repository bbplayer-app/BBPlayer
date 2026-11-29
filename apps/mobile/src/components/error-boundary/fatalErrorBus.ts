import { toError } from './toError'

type FatalErrorListener = (error: Error) => void

const listeners = new Set<FatalErrorListener>()

/** 根错误页订阅 ErrorUtils 的致命错误，返回取消订阅函数 */
export function subscribeFatalError(listener: FatalErrorListener) {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}

/**
 * 通知根错误页显示出错界面。
 *
 * Sentry 启用时由它的 ReactNativeErrorHandlers 集成通知 GlobalErrorBoundary；
 * 关闭数据采集或非官方构建时该集成不会安装，只能走这里。
 *
 * @returns 有订阅者接手时为 true，调用方不应再交给 RN 默认处理（会直接崩溃退出）
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- ErrorUtils 的 handler 可能收到 null、字符串等任意值
export function publishFatalError(thrown: unknown): boolean {
	if (listeners.size === 0) return false

	const error = toError(thrown)

	for (const listener of listeners) {
		try {
			listener(error)
		} catch {
			// 订阅者自身出错不能打断致命错误的处理流程
		}
	}

	return true
}
