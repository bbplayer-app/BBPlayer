import { DownloadState } from '@bbplayer/orpheus'
import { StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import Animated from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import IconButton from '@/components/common/IconButton'
import {
	usePlayerAnchor,
	usePlayerTransition,
} from '@/features/player/components/main/PlayerTransition'
import { usePlayerHeaderAnimation } from '@/features/player/hooks/usePlayerHeaderAnimation'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import { useBatchDownloadStatus } from '@/hooks/queries/orpheus'

export function PlayerHeader({
	onMorePress,
	onBack,
	index,
	scrollX,
}: {
	onMorePress: () => void
	onBack: () => void
	index: number
	scrollX?: SharedValue<number>
}) {
	const currentTrack = useCurrentTrack()
	const header = usePlayerAnchor('header')
	const { enabled } = usePlayerTransition()

	const { data: downloadStatus } = useBatchDownloadStatus(
		currentTrack?.uniqueKey ? [currentTrack.uniqueKey] : [],
	)

	const title = currentTrack?.title ?? '正在播放'

	const statusText =
		downloadStatus?.[currentTrack?.uniqueKey ?? ''] === DownloadState.COMPLETED
			? '正在播放 (已缓存)'
			: '正在播放'

	const { titleStyle, statusStyle } = usePlayerHeaderAnimation(index, scrollX)

	return (
		<View style={styles.container}>
			{
				<IconButton
					testID='player-close'
					icon={index === 0 ? 'chevron-down' : 'chevron-left'}
					size={24}
					onPress={onBack}
				/>
			}
			<View
				ref={header.ref}
				accessible={enabled && index === 1}
				accessibilityLabel={index === 1 ? title : statusText}
				onLayout={header.measure}
				collapsable={false}
				style={styles.titleContainer}
			>
				<Animated.View
					style={[styles.headerTextContainer, statusStyle]}
					pointerEvents='none'
				>
					<Text
						variant='titleMedium'
						numberOfLines={1}
						style={styles.text}
					>
						{statusText}
					</Text>
				</Animated.View>
				{!enabled && (
					<Animated.View
						style={[styles.headerTextContainer, titleStyle]}
						pointerEvents='none'
					>
						<Text
							variant='titleMedium'
							numberOfLines={1}
							style={styles.text}
						>
							{title}
						</Text>
					</Animated.View>
				)}
			</View>
			<IconButton
				testID='player-more'
				icon='dots-vertical'
				size={24}
				onPress={onMorePress}
			/>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: 16,
		paddingVertical: 8,
	},
	titleContainer: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
		height: 40,
	},
	headerTextContainer: {
		...StyleSheet.absoluteFill,
		justifyContent: 'center',
		alignItems: 'center',
	},
	text: {
		textAlign: 'center',
	},
})
