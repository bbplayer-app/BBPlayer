import { StyleSheet, type StyleProp, View, type ViewStyle } from 'react-native'
import { Text, useTheme } from 'react-native-paper'

import Button from '@/components/common/Button'

interface PlaylistErrorProps {
	text?: string
	onRetry?: () => void
	style?: StyleProp<ViewStyle>
}

export function PlaylistError({
	text = '加载失败',
	onRetry,
	style,
}: PlaylistErrorProps) {
	const { colors } = useTheme()

	return (
		<View
			style={[styles.container, { backgroundColor: colors.background }, style]}
		>
			<Text
				variant='titleMedium'
				style={styles.text}
			>
				{text}
			</Text>
			{onRetry && (
				<Button
					testID='playlist-retry'
					onPress={onRetry}
					mode='contained'
				>
					重试
				</Button>
			)}
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
		padding: 16,
	},
	text: {
		textAlign: 'center',
		marginBottom: 16,
	},
})
