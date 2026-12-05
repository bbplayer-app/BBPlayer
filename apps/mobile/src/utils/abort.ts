export interface TimeoutSignal {
	signal: AbortSignal
	dispose: () => void
}

/**
 * 把调用方（React Query）的取消信号与超时合并成一个 signal。
 *
 * 每次请求都必须新建一个，并在 finally 里 dispose，否则定时器和父级监听器会泄漏；
 * 父级 abort（换词、关闭页面）与超时都会真正取消底层 fetch。
 */
export function withTimeoutSignal(
	parent: AbortSignal | undefined,
	timeoutMs: number,
): TimeoutSignal {
	const controller = new AbortController()

	const abortFromParent = () => controller.abort(parent?.reason)

	if (parent?.aborted) {
		controller.abort(parent.reason)
	} else {
		parent?.addEventListener('abort', abortFromParent)
	}

	const timer = setTimeout(() => {
		controller.abort(new Error(`请求超时（${timeoutMs}ms）`))
	}, timeoutMs)

	return {
		signal: controller.signal,
		dispose: () => {
			clearTimeout(timer)
			parent?.removeEventListener('abort', abortFromParent)
		},
	}
}
