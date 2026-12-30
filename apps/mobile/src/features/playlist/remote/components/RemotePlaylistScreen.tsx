import type { LegendListRef } from '@legendapp/list/react-native'
import type { ImageRef } from 'expo-image'
import { useIsFocused, useRouter, useLocalSearchParams } from 'expo-router'
import type { ComponentProps, ReactElement, ReactNode, RefObject } from 'react'
import { useMemo } from 'react'
import { Pressable, View } from 'react-native'
import { Appbar, Text } from 'react-native-paper'
import Animated, {
	FadeIn,
	SharedTransitionBoundary,
} from 'react-native-reanimated'

import PlaylistDetailLayout from '@/components/layout/PlaylistDetailLayout'
import { getPlaylistPreview } from '@/features/playlist/remote/preview'
import {
	appBarHeight,
	CollapsingPlaylistHeader,
	usePlaylistCollapse,
	type PlaylistCollapse,
} from '@/features/playlist/shared/CollapsingPlaylistHeader'
import { PlaylistHeaderInfo } from '@/features/playlist/shared/PlaylistHeaderInfo'
import {
	TrackListItemSkeletonGroup,
	PlaylistPageSkeleton,
} from '@/features/playlist/skeletons/PlaylistSkeleton'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'

import { PlaylistActions } from './PlaylistHeader'

const reveal = FadeIn.duration(160)

type ListBindings = PlaylistCollapse['listProps'] & {
	listRef: RefObject<LegendListRef | null>
	sharedValues: { scrollOffset: PlaylistCollapse['scrollOffset'] }
	ListHeaderComponent: ReactElement | null
}

interface ScreenProps {
	resource: string
	listRef: ListBindings['listRef']
	onTitlePress: ComponentProps<typeof Pressable>['onPress']
	backgroundColor: string
	ready: boolean
	selectedCount?: number
	actions?: ReactNode
	header?: ComponentProps<typeof PlaylistActions> & {
		title: string
		subtitles: string | string[]
		cover: ImageRef | null
	}
	children?: (bindings: ListBindings) => ReactNode
}

export function RemotePlaylistScreen({
	resource,
	listRef,
	onTitlePress,
	backgroundColor,
	ready,
	selectedCount,
	actions,
	header,
	children,
}: ScreenProps) {
	const router = useRouter()
	const focused = useIsFocused()
	const { fromLibrary } = useLocalSearchParams<{ fromLibrary?: string }>()
	const { isTwoPane } = useResponsiveLayout()
	const collapse = usePlaylistCollapse(listRef)

	const key =
		fromLibrary === 'collection' && resource.startsWith('favorite-')
			? 'collection-' + resource
			: resource

	const preview = useMemo(
		() => (fromLibrary ? getPlaylistPreview(key) : undefined),
		[fromLibrary, key],
	)

	const title =
		header?.title ??
		preview?.title ??
		(resource === 'toview' ? '稍后再看' : undefined)

	if (!title) return <PlaylistPageSkeleton animate={ready} />

	const placeholderSource = fromLibrary === 'favorite' && !!preview

	const playlist = {
		id:
			preview || (resource === 'toview' && fromLibrary === '1')
				? key
				: 'detail-' + key,
		title,
		placeholderSource,
		coverUrl: placeholderSource ? undefined : (header?.cover ?? preview?.cover),
		detailCover: placeholderSource ? header?.cover : undefined,
	}

	const selecting = selectedCount !== undefined
	const subtitles = header?.subtitles

	const info = (
		<View>
			<PlaylistHeaderInfo
				playlist={playlist}
				collapse={collapse}
			>
				{header && (
					<Animated.View entering={reveal}>
						<Text
							variant='bodyMedium'
							style={isTwoPane && { textAlign: 'center' }}
							numberOfLines={Array.isArray(subtitles) ? subtitles.length : 1}
						>
							{Array.isArray(subtitles) ? subtitles.join('\n') : subtitles}
						</Text>
					</Animated.View>
				)}
			</PlaylistHeaderInfo>
			{header && (
				<Animated.View entering={reveal}>
					<PlaylistActions {...header} />
				</Animated.View>
			)}
		</View>
	)

	return (
		<SharedTransitionBoundary isActive={focused}>
			<View style={{ flex: 1, backgroundColor }}>
				<Appbar.Header
					elevated
					style={{ backgroundColor: 'transparent' }}
				>
					{selecting ? (
						<Appbar.Content
							title={`已选择\u2009${selectedCount}\u2009首`}
							onPress={onTitlePress}
						/>
					) : (
						<>
							<Appbar.BackAction onPress={() => router.back()} />
							<Pressable
								accessibilityLabel={isTwoPane ? '双击回到顶部' : title}
								onLayout={isTwoPane ? undefined : collapse.measureBar}
								style={{ flex: 1, height: appBarHeight }}
								onPress={onTitlePress}
							/>
						</>
					)}
					{actions}
				</Appbar.Header>
				{!isTwoPane && (
					<View
						style={{ zIndex: 5 }}
						pointerEvents='box-none'
					>
						<CollapsingPlaylistHeader
							playlist={playlist}
							collapse={collapse}
							selecting={selecting}
						/>
					</View>
				)}
				<PlaylistDetailLayout header={info}>
					{(listHeader) =>
						children ? (
							<Animated.View
								entering={reveal}
								style={{ flex: 1 }}
							>
								{children({
									...collapse.listProps,
									listRef,
									ListHeaderComponent: listHeader,
									sharedValues: { scrollOffset: collapse.scrollOffset },
								})}
							</Animated.View>
						) : (
							<View>
								{listHeader}
								<TrackListItemSkeletonGroup
									count={3}
									animate={ready}
								/>
							</View>
						)
					}
				</PlaylistDetailLayout>
			</View>
		</SharedTransitionBoundary>
	)
}
