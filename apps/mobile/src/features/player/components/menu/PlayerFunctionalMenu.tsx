import { TvFocusScope } from '@bbplayer/native'
import { Computed } from '@legendapp/state/react'
import { TrueSheet } from '@lodev09/react-native-true-sheet'
import { useCallback, useEffect, useRef } from 'react'
import type { ScrollViewInstance } from 'react-native'
import { ScrollView, useWindowDimensions } from 'react-native'
import { useTheme } from 'react-native-paper'

import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import useAppStore from '@/hooks/stores/useAppStore'
import { useDeferredSheetAction } from '@/hooks/ui/useDeferredSheetAction'

import { MusicFunctionalMenu } from './MusicFunctionalMenu'
import { PodcastFunctionalMenu } from './PodcastFunctionalMenu'

const MAX_HEIGHT_RATIO = 0.6

export function PlayerFunctionalMenu({
	menuVisible,
	setMenuVisible,
}: {
	menuVisible: boolean
	setMenuVisible: (visible: boolean) => void
}) {
	const { colors } = useTheme()
	const { height: windowHeight } = useWindowDimensions()
	const pureWhiteBackground = useAppStore((s) => s.settings.pureWhiteBackground)
	const sheetRef = useRef<TrueSheet>(null)
	const scrollViewRef = useRef<ScrollViewInstance>(null)
	const isPresented = useRef(false)
	const { deferAction, runPendingAction } = useDeferredSheetAction()

	useEffect(() => {
		if (menuVisible) {
			sheetRef.current?.present().catch(() => {
				// Ignore error
			})
		} else {
			if (isPresented.current) {
				sheetRef.current?.dismiss().catch(() => {
					// Ignore error
				})
			}
		}
	}, [menuVisible])

	const onDismiss = useCallback(() => {
		isPresented.current = false
		setMenuVisible(false)
		runPendingAction()
	}, [setMenuVisible, runPendingAction])

	const onPresent = useCallback(() => {
		isPresented.current = true

		if (!menuVisible) {
			sheetRef.current?.dismiss().catch(() => {
				// Ignore error
			})
		}
	}, [menuVisible])

	const handleAction = useCallback(
		(action: () => void) => {
			deferAction(action)
			setMenuVisible(false)
		},
		[deferAction, setMenuVisible],
	)

	return (
		<TrueSheet
			ref={sheetRef}
			detents={['auto']}
			// 菜单项较多时 auto 会几乎撑满屏幕，顶部的项不好够到，限制高度后多出的内容在 ScrollView 里滚动
			maxContentHeight={windowHeight * MAX_HEIGHT_RATIO}
			cornerRadius={24}
			backgroundColor={colors.elevation.level1}
			dimOpacity={pureWhiteBackground ? 0 : undefined}
			style={{ flex: 1 }}
			onDidDismiss={onDismiss}
			onDidPresent={onPresent}
			scrollableRef={scrollViewRef}
		>
			<TvFocusScope style={{ flex: 1 }}>
				<ScrollView
					ref={scrollViewRef}
					style={{ marginTop: 32, flex: 1 }}
				>
					<Computed>
						{playbackContextStore$.context.mode.get() === 'podcast' ? (
							<PodcastFunctionalMenu onAction={handleAction} />
						) : (
							<MusicFunctionalMenu onAction={handleAction} />
						)}
					</Computed>
				</ScrollView>
			</TvFocusScope>
		</TrueSheet>
	)
}
