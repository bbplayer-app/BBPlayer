import * as Sentry from '@sentry/react-native'
import { useQueryErrorResetBoundary } from '@tanstack/react-query'
import type { ErrorInfo, ReactNode } from 'react'
import { Component } from 'react'

import { ProjectScope } from '@/types/core/scope'
import log from '@/utils/log'

const logger = log.extend('UI.ErrorBoundary')

/** 两次出错间隔小于这个时间，视为重试没能解决问题 */
const RETRY_WINDOW_MS = 5000

/** 在 RETRY_WINDOW_MS 内连续出错达到这个次数后，不再提供重试 */
const MAX_QUICK_FAILURES = 2

export interface ErrorFallbackProps {
	error: Error
	/** boundary 名，也是 Sentry 上的 `errorBoundary` tag */
	boundary: string
	route: string | undefined
	/** Sentry 事件 ID，没有开启数据上报时为空 */
	eventId: string | undefined
	componentStack: string | undefined
	/** 刚重试完又立刻出错时为 false，再重试大概率还是同样的结果 */
	canRetry: boolean
	reset: () => void
}

export interface AppErrorBoundaryProps {
	/** 唯一标识出错位置，例如 `screen:player`、`player.lyrics` */
	name: string
	scope?: ProjectScope
	route?: string
	/** 任意一项变化时自动清除错误状态，例如换歌、换路由参数 */
	resetKeys?: readonly unknown[]
	onReset?: () => void
	/** 捕获到错误后调用，用于让依赖子树挂载的外部状态（如等待挂载的 promise）收尾 */
	onError?: (error: Error) => void
	/**
	 * 渲染函数（会被直接调用，不是组件），里面不能用 hook，需要 hook 时返回一个组件元素。
	 * 为 null 时出错的部分直接不渲染
	 */
	fallback: ((props: ErrorFallbackProps) => ReactNode) | null
	children: ReactNode
}

interface BoundaryState {
	error: Error | null
	eventId: string | undefined
	componentStack: string | undefined
	canRetry: boolean
}

const INITIAL_STATE: BoundaryState = {
	error: null,
	eventId: undefined,
	componentStack: undefined,
	canRetry: true,
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JS 可以 throw 任意值，这里就是把它归一化成 Error 的地方
function toError(thrown: unknown): Error {
	if (thrown instanceof Error) return thrown

	return new Error(`渲染时抛出了非 Error 值：${String(thrown)}`, {
		cause: thrown,
	})
}

function keysChanged(
	prev: readonly unknown[] | undefined,
	next: readonly unknown[] | undefined,
) {
	if (prev === next) return false

	if (!prev || !next || prev.length !== next.length) return true

	return prev.some((value, i) => !Object.is(value, next[i]))
}

class BoundaryCore extends Component<
	AppErrorBoundaryProps & { resetQueries: () => void },
	BoundaryState
> {
	state = INITIAL_STATE
	private lastResetAt = 0
	private quickFailures = 0

	// React 的类型声明是 Error，但实际可能收到任意被 throw 的值，所以仍然过一遍 toError
	static getDerivedStateFromError(thrown: Error): Partial<BoundaryState> {
		return { error: toError(thrown) }
	}

	componentDidCatch(thrown: Error, info: ErrorInfo) {
		const error = toError(thrown)
		const { name, scope = ProjectScope.UI, route } = this.props
		const componentStack = info.componentStack ?? undefined

		const now = Date.now()
		this.quickFailures =
			now - this.lastResetAt < RETRY_WINDOW_MS ? this.quickFailures + 1 : 1

		logger.error(
			'ui.error_boundary.caught',
			{ 'ui.error_boundary': name, 'ui.route': route },
			error,
		)

		const eventId = Sentry.captureException(error, {
			level: 'error',
			tags: { errorBoundary: name, appScope: scope, route: route ?? 'unknown' },
			contexts: componentStack ? { react: { componentStack } } : undefined,
		})

		this.setState({
			eventId,
			componentStack,
			canRetry: this.quickFailures < MAX_QUICK_FAILURES,
		})

		this.props.onError?.(error)
	}

	componentDidUpdate(prevProps: AppErrorBoundaryProps) {
		if (
			this.state.error &&
			keysChanged(prevProps.resetKeys, this.props.resetKeys)
		) {
			// 内容本身变了，不算作一次重试
			this.lastResetAt = 0
			this.quickFailures = 0
			this.clear()
		}
	}

	private clear() {
		this.props.onReset?.()
		this.props.resetQueries()
		this.setState(INITIAL_STATE)
	}

	reset = () => {
		this.lastResetAt = Date.now()
		this.clear()
	}

	render() {
		const { error, eventId, componentStack, canRetry } = this.state

		if (!error) return this.props.children

		const { fallback, name, route } = this.props

		return fallback
			? fallback({
					error,
					boundary: name,
					route,
					eventId,
					componentStack,
					canRetry,
					reset: this.reset,
				})
			: null
	}
}

/**
 * 捕获子树渲染阶段的错误，上报 Sentry 并显示 fallback。
 *
 * 只能接住渲染、生命周期和 effect 中同步抛出的错误；事件回调、Promise、worklet 里的错误
 * 仍然走 toastAndLogError / reportErrorToSentry。
 */
export default function AppErrorBoundary(props: AppErrorBoundaryProps) {
	// 没有 Provider 时 hook 返回默认实例，根部也能用
	const { reset } = useQueryErrorResetBoundary()

	return (
		<BoundaryCore
			{...props}
			resetQueries={reset}
		/>
	)
}
