import { useRouter } from 'expo-router'
import { Suspense, useEffect, useState } from 'react'
import { Keyboard, Platform, StyleSheet, View } from 'react-native'
import { Portal } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import AnimatedModalOverlay from '@/components/common/AnimatedModalOverlay'
import { SectionErrorBoundary } from '@/components/error-boundary'
import { modalRegistry } from '@/components/ModalRegistry'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { useModalStore } from '@/hooks/stores/useModalStore'

export default function ModalHost() {
	const modals = useModalStore((state) => state.modals)
	const closeTop = useModalStore((s) => s.closeTop)
	const eventEmitter = useModalStore((s) => s.eventEmitter)
	const [canUnmountHost, setCanUnmountHost] = useState(modals.length === 0)
	const router = useRouter()

	usePreventRemove(modals.length > 0, () => {
		if (modals[modals.length - 1].options?.dismissible === false) {
			return
		}

		closeTop()
	})

	useEffect(() => {
		if (modals.length > 0) {
			setCanUnmountHost(false)

			return
		}

		Keyboard.dismiss()

		if (router.canGoBack()) {
			setCanUnmountHost(true)
			router.back()
			setImmediate(() => {
				eventEmitter.emit('modalHostDidClose')
			})
		}
	}, [eventEmitter, modals, router])

	if (canUnmountHost) return null

	const content = (
		<View
			style={StyleSheet.absoluteFill}
			pointerEvents='box-none'
		>
			{modals.map((m, idx) => {
				const Component = modalRegistry[m.key]

				if (!Component) return null
				const zIndex = 1000 + idx * 100

				return (
					<AnimatedModalOverlay
						key={m.key}
						visible
						onDismiss={() => {
							if (
								m.options?.dismissible === undefined ||
								m.options?.dismissible
							) {
								useModalStore.getState().close(m.key)
							}
						}}
						contentStyle={{ zIndex }}
					>
						<SectionErrorBoundary
							name={`modal.${m.key}`}
							title='窗口出错了'
							style={styles.errorCard}
							// 出错后无论 dismissible 与否都要能关掉
							onClose={() => useModalStore.getState().close(m.key)}
						>
							<Suspense
								fallback={
									<View style={styles.loadingContainer}>
										<ActivityIndicator size='large' />
									</View>
								}
							>
								{/*
	            // @ts-expect-error -- 懒得管了*/}
								<Component {...m.props} />
							</Suspense>
						</SectionErrorBoundary>
					</AnimatedModalOverlay>
				)
			})}
		</View>
	)

	// iOS 的 transparentModal 是单独的原生窗口，Portal 会把内容渲染到窗口下面，触摸到不了。
	return Platform.OS === 'ios' ? content : <Portal>{content}</Portal>
}

const styles = StyleSheet.create({
	errorCard: {
		width: 320,
		maxWidth: '90%',
		alignSelf: 'center',
	},
	loadingContainer: {
		width: 200,
		height: 150,
		alignSelf: 'center',
		justifyContent: 'center',
		alignItems: 'center',
	},
})
