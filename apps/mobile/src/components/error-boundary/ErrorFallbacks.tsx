import { useRouter } from 'expo-router'
import type { StyleProp, ViewStyle } from 'react-native'
import { ScrollView, StyleSheet, View } from 'react-native'
import { Icon, Text, useTheme } from 'react-native-paper'

import Button from '@/components/common/Button'
import { flatErrorMessage } from '@/utils/log'

import type { ErrorFallbackProps } from './AppErrorBoundary'
import { openErrorFeedback } from './feedback'

function DevErrorDetails({
	error,
	componentStack,
}: Pick<ErrorFallbackProps, 'error' | 'componentStack'>) {
	const { colors } = useTheme()

	if (!__DEV__) return null

	return (
		<ScrollView
			style={[styles.devDetails, { borderColor: colors.outlineVariant }]}
			contentContainerStyle={styles.devDetailsContent}
		>
			<Text
				variant='bodySmall'
				selectable
				style={{ color: colors.onSurfaceVariant }}
			>
				{[error.stack, componentStack].filter(Boolean).join('\n\n')}
			</Text>
		</ScrollView>
	)
}

/** 整个页面出错时的 fallback，显示在页面原本的位置，导航栏和播放条不受影响 */
export function ScreenErrorFallback(props: ErrorFallbackProps) {
	const { error, canRetry, reset } = props
	const { colors } = useTheme()
	const router = useRouter()
	const canGoBack = router.canGoBack()

	return (
		<View style={[styles.screen, { backgroundColor: colors.background }]}>
			<Icon
				source='alert-circle-outline'
				size={48}
				color={colors.error}
			/>
			<Text
				variant='titleLarge'
				style={[styles.title, { color: colors.onBackground }]}
			>
				页面出错了
			</Text>
			<Text
				variant='bodyMedium'
				numberOfLines={4}
				style={[styles.message, { color: colors.onSurfaceVariant }]}
			>
				{canRetry
					? flatErrorMessage(error)
					: `重试后仍然出错：${flatErrorMessage(error)}`}
			</Text>
			<DevErrorDetails
				error={error}
				componentStack={props.componentStack}
			/>
			<View style={styles.actions}>
				{canRetry && (
					<Button
						testID='error-boundary-retry'
						mode='contained'
						onPress={reset}
					>
						重试
					</Button>
				)}
				{canGoBack && (
					<Button
						testID='error-boundary-back'
						mode={canRetry ? 'contained-tonal' : 'contained'}
						onPress={() => router.back()}
					>
						返回
					</Button>
				)}
				<Button
					testID='error-boundary-feedback'
					mode='text'
					onPress={() => void openErrorFeedback(props)}
				>
					反馈
				</Button>
			</View>
		</View>
	)
}

/** 页面内某个区块出错时的 fallback，只占用该区块的位置 */
export function SectionErrorFallback({
	title = '这里出错了',
	style,
	onClose,
	...props
}: ErrorFallbackProps & {
	title?: string
	style?: StyleProp<ViewStyle>
	/** 提供时显示关闭按钮，用于弹窗等可以直接关掉的区块 */
	onClose?: () => void
}) {
	const { error, canRetry, reset } = props
	const { colors } = useTheme()

	return (
		<View
			style={[
				styles.section,
				{ backgroundColor: colors.elevation.level2 },
				style,
			]}
		>
			<Text
				variant='titleSmall'
				style={{ color: colors.onSurface }}
			>
				{title}
			</Text>
			<Text
				variant='bodySmall'
				numberOfLines={3}
				style={[styles.sectionMessage, { color: colors.onSurfaceVariant }]}
			>
				{flatErrorMessage(error)}
			</Text>
			<View style={styles.sectionActions}>
				{onClose && (
					<Button
						mode='text'
						onPress={onClose}
					>
						关闭
					</Button>
				)}
				<Button
					mode='text'
					onPress={() => void openErrorFeedback(props)}
				>
					反馈
				</Button>
				{canRetry && (
					<Button
						mode='text'
						onPress={reset}
					>
						重试
					</Button>
				)}
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		padding: 24,
	},
	title: {
		marginTop: 12,
		marginBottom: 8,
		fontWeight: 'bold',
	},
	message: {
		textAlign: 'center',
		marginBottom: 16,
	},
	actions: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		justifyContent: 'center',
		gap: 8,
	},
	devDetails: {
		alignSelf: 'stretch',
		maxHeight: 200,
		marginBottom: 16,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: 8,
	},
	devDetailsContent: {
		padding: 8,
	},
	section: {
		margin: 16,
		padding: 16,
		borderRadius: 16,
	},
	sectionMessage: {
		marginTop: 4,
	},
	sectionActions: {
		flexDirection: 'row',
		justifyContent: 'flex-end',
		marginTop: 8,
	},
})
