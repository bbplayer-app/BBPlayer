import { TrueSheet } from '@lodev09/react-native-true-sheet'
import { type ReactNode, useRef } from 'react'
import { ScrollView, type ScrollViewInstance, View } from 'react-native'
import { IconButton, Text, useTheme } from 'react-native-paper'

function dismiss() {
	void TrueSheet.dismiss('segment-editor-sheet')
}

export default function SegmentSheet({
	title,
	children,
	onClose,
}: {
	title: string
	children: (dismiss: () => void) => ReactNode
	onClose: () => void
}) {
	const scroll = useRef<ScrollViewInstance>(null)
	const { colors } = useTheme()

	return (
		<TrueSheet
			name='segment-editor-sheet'
			initialDetentIndex={0}
			initialDetentAnimated
			detents={['auto']}
			cornerRadius={24}
			backgroundColor={colors.elevation.level1}
			scrollableRef={scroll}
			onDidDismiss={onClose}
			style={{ flex: 1 }}
		>
			<View style={{ flex: 1 }}>
				<View
					style={{
						flexDirection: 'row',
						alignItems: 'center',
						justifyContent: 'space-between',
						paddingLeft: 20,
						paddingRight: 6,
						paddingTop: 12,
					}}
				>
					<Text variant='titleLarge'>{title}</Text>
					<IconButton
						icon='close'
						accessibilityLabel='关闭'
						onPress={dismiss}
					/>
				</View>
				<ScrollView
					ref={scroll}
					nestedScrollEnabled
					keyboardShouldPersistTaps='handled'
					contentContainerStyle={{
						paddingHorizontal: 20,
						paddingVertical: 12,
						paddingBottom: 48,
						gap: 14,
					}}
				>
					{children(dismiss)}
				</ScrollView>
			</View>
		</TrueSheet>
	)
}
