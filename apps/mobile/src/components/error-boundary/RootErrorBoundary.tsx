import * as Sentry from '@sentry/react-native'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'

import { subscribeFatalError } from './fatalErrorBus'
import RootErrorFallback from './RootErrorFallback'

/**
 * 根边界：渲染错误和 ErrorUtils 的致命错误都显示根错误页。
 *
 * Sentry 启用时致命错误由 GlobalErrorBoundary 自己接住；关闭数据采集时 Sentry 的错误处理集成
 * 不会安装，改由 sentry.ts 里的全局 handler 通过 fatalErrorBus 通知这里。
 */
export default function RootErrorBoundary({
	children,
}: {
	children: ReactNode
}) {
	const [fatalError, setFatalError] = useState<Error | null>(null)

	useEffect(
		() =>
			subscribeFatalError((error) => {
				// 保留第一个错误，后续错误不覆盖用户正在看的内容
				setFatalError((current) => current ?? error)
			}),
		[],
	)

	if (fatalError) {
		return (
			<RootErrorFallback
				error={fatalError}
				boundary='root'
				route={undefined}
				eventId={undefined}
				componentStack={undefined}
				canRetry
				reset={() => setFatalError(null)}
			/>
		)
	}

	return (
		<Sentry.GlobalErrorBoundary
			beforeCapture={(scope) => {
				scope.setTag('errorBoundary', 'root')
			}}
			// oxlint-disable-next-line @typescript-eslint/unbound-method
			fallback={({ error, componentStack, eventId, resetError }) => (
				<RootErrorFallback
					error={error instanceof Error ? error : new Error(String(error))}
					boundary='root'
					route={undefined}
					eventId={eventId || undefined}
					componentStack={componentStack || undefined}
					canRetry
					reset={resetError}
				/>
			)}
		>
			{children}
		</Sentry.GlobalErrorBoundary>
	)
}
