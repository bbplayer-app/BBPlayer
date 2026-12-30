import { Checkbox, Host } from '@expo/ui'
import { memo } from 'react'
import { View } from 'react-native'

import { controlLabel } from './controlLabel'

export type UniversalCheckboxProps = {
	status: 'checked' | 'unchecked' | 'indeterminate'
	onPress?: () => void
	disabled?: boolean
	accessibilityLabel?: string
	testID?: string
}

const UniversalCheckbox = memo(function UniversalCheckbox({
	accessibilityLabel,
	disabled,
	onPress,
	status,
	testID,
}: UniversalCheckboxProps) {
	const checkbox = (
		<Host matchContents>
			<Checkbox
				modifiers={
					accessibilityLabel ? [controlLabel(accessibilityLabel)] : undefined
				}
				disabled={disabled}
				onValueChange={() => onPress?.()}
				testID={testID}
				value={status === 'checked'}
			/>
		</Host>
	)

	if (!onPress) {
		return <View pointerEvents='none'>{checkbox}</View>
	}

	return checkbox
})

export default UniversalCheckbox
