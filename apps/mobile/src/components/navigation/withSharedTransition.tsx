import { useIsFocused } from 'expo-router'
import type { ComponentType } from 'react'
import { SharedTransitionBoundary } from 'react-native-reanimated'

export function withSharedTransition(Screen: ComponentType) {
	return function SharedTransitionScreen() {
		const focused = useIsFocused()

		return (
			<SharedTransitionBoundary isActive={focused}>
				<Screen />
			</SharedTransitionBoundary>
		)
	}
}
