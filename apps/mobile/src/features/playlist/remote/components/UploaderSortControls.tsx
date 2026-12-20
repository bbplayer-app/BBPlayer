import { memo } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, TouchableRipple, useTheme } from 'react-native-paper'

import type { BilibiliUserUploadedVideosOrder } from '@/types/apis/bilibili'

interface UploaderSortControlsProps {
	value: BilibiliUserUploadedVideosOrder
	onChange: (value: BilibiliUserUploadedVideosOrder) => void
	isFetching?: boolean
}

const options: Array<{
	value: BilibiliUserUploadedVideosOrder
	label: string
}> = [
	{ value: 'pubdate', label: '最新发布' },
	{ value: 'click', label: '播放最多' },
	{ value: 'stow', label: '收藏最多' },
]

export const UploaderSortControls = memo(function UploaderSortControls({
	value,
	onChange,
	isFetching = false,
}: UploaderSortControlsProps) {
	const { colors } = useTheme()

	return (
		<View style={[styles.container, isFetching && styles.fetching]}>
			<Text
				variant='labelLarge'
				style={styles.label}
			>
				排序
			</Text>
			<View
				accessibilityRole='radiogroup'
				style={styles.options}
			>
				{options.map((option) => {
					const selected = value === option.value

					return (
						<TouchableRipple
							key={option.value}
							testID={`uploader-sort-${option.value}`}
							accessibilityRole='radio'
							accessibilityState={{
								checked: selected,
								disabled: isFetching,
							}}
							onPress={() => onChange(option.value)}
							disabled={isFetching}
							style={[
								styles.option,
								{
									backgroundColor: selected ? colors.primary : 'transparent',
									borderColor: selected ? colors.primary : colors.outline,
								},
							]}
						>
							<Text
								variant='labelMedium'
								style={{
									color: selected ? colors.onPrimary : colors.onSurface,
								}}
							>
								{option.label}
							</Text>
						</TouchableRipple>
					)
				})}
			</View>
		</View>
	)
})

const styles = StyleSheet.create({
	container: {
		paddingHorizontal: 16,
		paddingTop: 12,
		paddingBottom: 16,
	},
	fetching: {
		opacity: 0.7,
	},
	label: {
		marginBottom: 8,
	},
	options: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 8,
	},
	option: {
		borderWidth: 1,
		borderRadius: 18,
		paddingHorizontal: 14,
		paddingVertical: 7,
		overflow: 'hidden',
	},
})
