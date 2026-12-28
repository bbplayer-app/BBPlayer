import { Computed } from '@legendapp/state/react'
import * as Clipboard from 'expo-clipboard'
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { TouchableRipple } from 'react-native-paper'
import Animated, { useAnimatedStyle, clamp } from 'react-native-reanimated'

import { usePlaylistSidebar } from '@/components/layout/PlaylistDetailLayout'
import {
	PlaylistHeaderCover,
	PlaylistTitle,
} from '@/features/playlist/shared/PlaylistTransition'
import toast from '@/utils/toast'

import type {
	PlaylistCollapse,
	PlaylistArtwork,
} from './CollapsingPlaylistHeader'

export function PlaylistHeaderInfo({
	playlist,
	collapse,
	children,
}: {
	playlist: PlaylistArtwork
	collapse: PlaylistCollapse
	children: ReactNode
}) {
	const sidebar = usePlaylistSidebar()

	const { showFullTitle$, size, titleHeight$, progress } = collapse

	const metaStyle = useAnimatedStyle(() => ({
		opacity: sidebar ? 1 : clamp(1 - progress.value * 1.6, 0, 1),
	}))

	return (
		<View
			style={[styles.headerContainer, sidebar && styles.sidebarHeaderContainer]}
		>
			{sidebar ? (
				<PlaylistHeaderCover
					id={playlist.id}
					cover={playlist.coverUrl}
					detailCover={playlist.detailCover}
					placeholderSource={playlist.placeholderSource}
					title={playlist.title}
				/>
			) : (
				<View style={{ width: size, height: size }} />
			)}
			<View
				style={[
					styles.headerTextContainer,
					sidebar
						? styles.sidebarHeaderTextContainer
						: { alignSelf: 'flex-start' },
				]}
			>
				<TouchableRipple
					accessibilityLabel={playlist.title}
					onPress={() => showFullTitle$.toggle()}
					onLongPress={async () => {
						const result = await Clipboard.setStringAsync(playlist.title)

						if (!result) {
							toast.error('复制失败')
						} else {
							toast.success('已复制标题到剪贴板')
						}
					}}
				>
					<Computed>
						{() =>
							sidebar ? (
								<PlaylistTitle
									id={playlist.id}
									variant='titleLarge'
									libraryLineLimit={playlist.placeholderSource ? 1 : undefined}
									numberOfLines={showFullTitle$.get() ? undefined : 2}
								>
									{playlist.title}
								</PlaylistTitle>
							) : (
								<View style={{ height: titleHeight$.get() }} />
							)
						}
					</Computed>
				</TouchableRipple>

				<Animated.View style={metaStyle}>{children}</Animated.View>
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	headerContainer: {
		flexDirection: 'row',
		margin: 16,
		alignItems: 'center',
	},
	sidebarHeaderContainer: {
		flexDirection: 'column',
		marginHorizontal: 24,
		marginTop: 24,
		gap: 8,
	},
	headerTextContainer: {
		marginLeft: 16,
		flex: 1,
		justifyContent: 'center',
		marginVertical: 8,
	},
	sidebarHeaderTextContainer: {
		marginLeft: 0,
		flex: 0,
		alignSelf: 'stretch',
		alignItems: 'center',
	},
})
