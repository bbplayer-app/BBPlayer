import type { ComponentProps, ReactNode } from 'react'

import { ProjectScope } from '@/types/core/scope'

import type { AppErrorBoundaryProps } from './AppErrorBoundary'
import AppErrorBoundary from './AppErrorBoundary'
import { ScreenErrorFallback, SectionErrorFallback } from './ErrorFallbacks'

export type { ErrorFallbackProps } from './AppErrorBoundary'

export { default as AppErrorBoundary } from './AppErrorBoundary'

type BoundaryOptions = Pick<
	AppErrorBoundaryProps,
	'name' | 'scope' | 'resetKeys' | 'onReset' | 'onError' | 'children'
>

/** 页面级 boundary：页面出错时显示整页的错误界面，提供重试、返回和反馈 */
export function ScreenErrorBoundary({
	routeName,
	children,
}: {
	routeName: string
	children: ReactNode
}) {
	return (
		<AppErrorBoundary
			name={`screen:${routeName}`}
			route={routeName}
			scope={ProjectScope.UI}
			// 必须包成元素：fallback 是普通函数调用，直接传组件会在 class 的 render 里调用 hook
			fallback={(fallbackProps) => <ScreenErrorFallback {...fallbackProps} />}
		>
			{children}
		</AppErrorBoundary>
	)
}

/** 区块级 boundary：只替换出错的区块，页面其余部分照常可用 */
export function SectionErrorBoundary({
	title,
	style,
	onClose,
	...props
}: BoundaryOptions &
	Pick<
		ComponentProps<typeof SectionErrorFallback>,
		'title' | 'style' | 'onClose'
	>) {
	return (
		<AppErrorBoundary
			{...props}
			fallback={(fallbackProps) => (
				<SectionErrorFallback
					{...fallbackProps}
					title={title}
					style={style}
					onClose={onClose}
				/>
			)}
		/>
	)
}

/**
 * 静默 boundary：出错时只上报，界面上换成 fallback（默认什么都不显示）。
 * 用于播放条、背景这类缺了也不影响主流程的部分。
 */
export function SilentErrorBoundary({
	fallback = null,
	...props
}: BoundaryOptions & { fallback?: ReactNode }) {
	return (
		<AppErrorBoundary
			{...props}
			fallback={() => fallback}
		/>
	)
}
