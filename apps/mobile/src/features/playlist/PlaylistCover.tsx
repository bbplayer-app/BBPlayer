import { useLocalSearchParams } from 'expo-router'
import type { ComponentProps } from 'react'
import { View } from 'react-native'
import { Text } from 'react-native-paper'
import Animated, { SharedTransition } from 'react-native-reanimated'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import { usePlaylistSidebar } from '@/components/layout/PlaylistDetailLayout'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { queryClient } from '@/lib/config/queryClient'

type CoverProps = ComponentProps<typeof CoverWithPlaceHolder>

type Preview = Pick<CoverProps, 'id' | 'title'> & { cover?: string | null }

export function prepareCover(coverTag: string, preview: Preview) {
	queryClient.setQueryData(['playlist-cover', coverTag], preview)

	return { coverTag }
}

const transition = SharedTransition.duration(350)
const artworkSize = 120

export function PlaylistTitle({
	tag,
	...props
}: ComponentProps<typeof Text> & { tag: string }) {
	return (
		<Animated.View
			sharedTransitionTag={`title-${tag}`}
			sharedTransitionStyle={transition}
		>
			<Text {...props} />
		</Animated.View>
	)
}

export function PlaylistHeaderTitle(props: ComponentProps<typeof Text>) {
	const { coverTag } = useLocalSearchParams<{ coverTag?: string }>()

	return coverTag && !Array.isArray(coverTag) ? (
		<PlaylistTitle
			tag={coverTag}
			{...props}
		/>
	) : (
		<Text {...props} />
	)
}

export function PlaylistCover({
	tag,
	size,
	...props
}: CoverProps & { tag?: string }) {
	if (!tag)
		return (
			<CoverWithPlaceHolder
				size={size}
				{...props}
			/>
		)

	return (
		<View
			style={{
				width: size,
				height: size,
				alignItems: 'center',
				justifyContent: 'center',
			}}
		>
			<Animated.View
				sharedTransitionTag={tag}
				sharedTransitionStyle={transition}
				style={{ transform: [{ scale: size / artworkSize }] }}
			>
				<CoverWithPlaceHolder
					cachePolicy='memory-disk'
					{...props}
					size={artworkSize}
				/>
			</Animated.View>
		</View>
	)
}

export function PlaylistHeaderCover(props: Omit<CoverProps, 'size'>) {
	const { coverTag } = useLocalSearchParams<{ coverTag?: string }>()
	const { isCompact } = useResponsiveLayout()
	const sidebar = usePlaylistSidebar()
	const size = sidebar ? 220 : isCompact ? 88 : 120
	const preview = usePlaylistPreview()

	return coverTag && !Array.isArray(coverTag) ? (
		<PlaylistCover
			{...props}
			cover={props.cover ?? preview?.cover}
			tag={coverTag}
			size={size}
		/>
	) : (
		<CoverWithPlaceHolder
			{...props}
			size={size}
		/>
	)
}

export function usePlaylistPreview() {
	const { coverTag } = useLocalSearchParams<{ coverTag?: string }>()

	return queryClient.getQueryData<Preview>(['playlist-cover', coverTag])
}
