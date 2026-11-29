import * as Updates from 'expo-updates'
import { useState } from 'react'
import {
	Appearance,
	Pressable,
	StyleSheet,
	Text,
	useColorScheme,
	View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { flatErrorMessage } from '@/utils/log'

import type { ErrorFallbackProps } from './AppErrorBoundary'
import { copyErrorReport, openIssuePage } from './feedback'

// 根部出错时 PaperProvider 已经卸载，只能用固定配色
const PALETTE = {
	light: {
		background: '#FEF7FF',
		text: '#1D1B20',
		secondary: '#49454F',
		primary: '#6750A4',
		onPrimary: '#FFFFFF',
	},
	dark: {
		background: '#141218',
		text: '#E6E0E9',
		secondary: '#CAC4D0',
		primary: '#D0BCFF',
		onPrimary: '#381E72',
	},
}

function reloadApp(fallback: () => void) {
	// 开发模式等无法重载的情况，退回到重新挂载
	Updates.reloadAsync().catch(fallback)
}

function ActionButton({
	label,
	filled,
	colors,
	onPress,
}: {
	label: string
	filled?: boolean
	colors: (typeof PALETTE)['light']
	onPress: () => void
}) {
	return (
		<Pressable
			accessibilityRole='button'
			onPress={onPress}
			style={[
				styles.button,
				filled
					? { backgroundColor: colors.primary }
					: { borderColor: colors.primary, borderWidth: 1 },
			]}
		>
			<Text
				style={[
					styles.buttonLabel,
					{ color: filled ? colors.onPrimary : colors.primary },
				]}
			>
				{label}
			</Text>
		</Pressable>
	)
}

/** 根 boundary 的 fallback：除了重试，还提供重启和复制错误信息 */
export default function RootErrorFallback(props: ErrorFallbackProps) {
	const { error, canRetry, reset } = props
	const scheme = useColorScheme() ?? Appearance.getColorScheme()
	const colors = PALETTE[scheme === 'dark' ? 'dark' : 'light']
	const insets = useSafeAreaInsets()

	// 根部出错时 ModalHost 已卸载，用不了 alert，只能在按钮和界面上直接提示
	const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>(
		'idle',
	)

	const copyLabel = {
		idle: '复制错误信息',
		copied: '已复制',
		failed: '复制失败',
	}[copyState]

	const copyReport = async () => {
		setCopyState((await copyErrorReport(props)) ? 'copied' : 'failed')
	}

	return (
		<View
			style={[
				styles.container,
				{
					backgroundColor: colors.background,
					paddingTop: insets.top + 20,
					paddingBottom: insets.bottom + 20,
				},
			]}
		>
			<Text style={[styles.title, { color: colors.text }]}>
				BBPlayer 出错了
			</Text>
			<Text
				selectable
				style={[styles.message, { color: colors.secondary }]}
			>
				{flatErrorMessage(error)}
			</Text>
			<View style={styles.actions}>
				{canRetry && (
					<ActionButton
						label='重试'
						filled
						colors={colors}
						onPress={reset}
					/>
				)}
				{Updates.isEnabled && (
					<ActionButton
						label='重启应用'
						filled={!canRetry}
						colors={colors}
						onPress={() => reloadApp(reset)}
					/>
				)}
				<ActionButton
					label={copyLabel}
					colors={colors}
					onPress={() => void copyReport()}
				/>
			</View>
			{copyState === 'copied' && (
				<Pressable
					accessibilityRole='link'
					onPress={openIssuePage}
					style={styles.issueLink}
				>
					<Text style={[styles.issueLinkText, { color: colors.primary }]}>
						已复制，去 GitHub 提 issue 并粘贴
					</Text>
				</Pressable>
			)}
		</View>
	)
}

const styles = StyleSheet.create({
	issueLink: {
		marginTop: 16,
		padding: 8,
	},
	issueLinkText: {
		fontSize: 14,
		textDecorationLine: 'underline',
	},
	container: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
	},
	title: {
		marginBottom: 8,
		fontWeight: 'bold',
		fontSize: 20,
	},
	message: {
		marginBottom: 20,
		textAlign: 'center',
	},
	actions: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		justifyContent: 'center',
		gap: 8,
	},
	button: {
		paddingHorizontal: 20,
		paddingVertical: 10,
		borderRadius: 20,
	},
	buttonLabel: {
		fontWeight: 'bold',
	},
})
