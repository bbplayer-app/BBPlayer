import { TrueSheet } from '@lodev09/react-native-true-sheet'
import { type ReactNode, useRef } from 'react'
import { ScrollView, type ScrollViewInstance, View } from 'react-native'
import { Button, IconButton, Text, useTheme } from 'react-native-paper'

function dismiss() {
	void TrueSheet.dismiss('segment-editor-sheet')
}

export default function SegmentSheet({
	description,
	footer,
	title,
	onDone,
	saving,
	children,
	onClose,
}: {
	description?: ReactNode
	footer?: (dismiss: () => void) => React.ReactElement
	title: string
	onDone?: (dismiss: () => void) => void
	saving?: boolean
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
			dismissible={!saving}
			draggable={!saving}
			onBackPress={() => true}
			detents={['auto']}
			cornerRadius={24}
			backgroundColor={colors.elevation.level1}
			footer={footer?.(dismiss)}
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
						paddingLeft: onDone ? 6 : 20,
						paddingRight: 6,
						paddingTop: 28,
					}}
				>
					{onDone ? (
						<>
							<Button
								disabled={saving}
								onPress={dismiss}
							>
								取消
							</Button>
							<Text variant='titleMedium'>{title}</Text>
							<Button
								disabled={saving}
								loading={saving}
								onPress={() => onDone(dismiss)}
							>
								完成
							</Button>
						</>
					) : (
						<>
							<Text variant='titleLarge'>{title}</Text>
							<IconButton
								icon='close'
								accessibilityLabel='关闭'
								disabled={saving}
								onPress={dismiss}
							/>
						</>
					)}
				</View>

				{description}
				<ScrollView
					ref={scroll}
					nestedScrollEnabled
					keyboardShouldPersistTaps='handled'
					contentContainerStyle={{
						paddingHorizontal: 20,
						paddingTop: 8,
						paddingBottom: footer ? 12 : 48,
						gap: footer ? 4 : 14,
					}}
				>
					{children(dismiss)}
				</ScrollView>
			</View>
		</TrueSheet>
	)
}
