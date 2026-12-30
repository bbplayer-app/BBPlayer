import type { ImageRef } from 'expo-image'
import type { ComponentProps } from 'react'
import { Text, View } from 'react-native'
import { useTheme } from 'react-native-paper'
import Animated, {
	FadeIn,
	SharedTransition,
	SharedTransitionType,
} from 'react-native-reanimated'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import {
	playlistPaneWidth,
	usePlaylistSidebar,
} from '@/components/layout/PlaylistDetailLayout'
import { useLibraryGrid } from '@/features/library/shared/useLibraryGrid'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { LIST_ITEM_COVER_SIZE } from '@/theme/dimensions'

type ViewMotion = ComponentProps<typeof Animated.View>['style']

type CoverProps = ComponentProps<typeof CoverWithPlaceHolder> & {
	detailCover?: ImageRef | null
	placeholderSource?: boolean
}

const duration = 320

// 滚动时只缩放内层图片，避免滚动样式覆盖共享过渡的 transform。
const coverTransition = SharedTransition.duration(duration)
	.defaultTransitionType(SharedTransitionType.PROGRESS_ANIMATION)
	.progressAnimation((values, progress) => {
		'worklet'
		const scale = 1 + (values.targetWidth / values.currentWidth - 1) * progress
		const shift = ((values.targetWidth - values.currentWidth) / 2) * progress

		return {
			opacity:
				values.currentOpacity +
				(values.targetOpacity - values.currentOpacity) * progress,
			width: values.currentWidth,
			height: values.currentHeight,
			originX:
				values.currentOriginX +
				(values.targetOriginX - values.currentOriginX) * progress +
				shift,
			originY:
				values.currentOriginY +
				(values.targetOriginY - values.currentOriginY) * progress +
				shift,
			transform: [
				{ matrix: [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
			],
		}
	})

// 两种字号同时可见的时间只占过渡中段，缩短文字重影。
const titleFade = SharedTransition.duration(duration)
	.defaultTransitionType(SharedTransitionType.PROGRESS_ANIMATION)
	.progressAnimation((values, progress) => {
		'worklet'
		const fade = Math.max(0, Math.min(1, (progress - 0.15) / 0.7))

		return {
			originX:
				values.currentOriginX +
				(values.targetOriginX - values.currentOriginX) * progress,
			originY:
				values.currentOriginY +
				(values.targetOriginY - values.currentOriginY) * progress,
			opacity:
				values.currentOpacity +
				(values.targetOpacity - values.currentOpacity) * fade,
		}
	})

export const artworkSize = 120

type TitleProps = {
	motion?: {
		expanded: ViewMotion
		folded: ViewMotion
		width: number | undefined
	}
	id: number | string
	children: string
	variant: 'titleMedium' | 'titleLarge'
	libraryLineLimit?: number
	numberOfLines?: number
}

export function PlaylistTitle({
	motion,
	id,
	variant,
	libraryLineLimit,
	children,
	numberOfLines,
}: TitleProps) {
	const { colors, fonts } = useTheme()
	const { width, isCompact, isTwoPane } = useResponsiveLayout()

	const detail = variant === 'titleLarge'
	const { isGrid, coverSize } = useLibraryGrid()
	// 音乐库两侧边距、行内边距、封面、间距和箭头。
	const rowWidth = width - 32 - 16 - LIST_ITEM_COVER_SIZE - 12 - 24
	const libraryWidth = isGrid ? coverSize : detail ? rowWidth : undefined

	const libraryLines = isGrid ? 2 : libraryLineLimit

	const detailWidth = isTwoPane
		? playlistPaneWidth(width) - 48
		: width - 48 - (isCompact ? 88 : artworkSize)

	const color = colors.onSurface
	const largeStyle = [fonts.titleLarge, { color, fontWeight: 'bold' as const }]
	const smallStyle = [fonts.titleMedium, { color }]

	// 两个共享节点各自锁定一种排版，交叉改变透明度，避免途中重新断行。
	return (
		<View
			style={[
				detail && { marginBottom: 8 },
				isTwoPane && { alignItems: 'center' },
			]}
		>
			<Animated.View
				sharedTransitionTag={`playlist-title-small-${id}`}
				sharedTransitionStyle={titleFade}
				aria-hidden={detail}
				pointerEvents='none'
				style={[
					{
						width: motion?.width ?? libraryWidth,
						position: detail ? 'absolute' : 'relative',
						opacity: detail ? 0 : 1,
					},
					motion?.folded,
				]}
			>
				<Text
					style={smallStyle}
					numberOfLines={motion?.width !== undefined ? 1 : libraryLines}
				>
					{children}
				</Text>
			</Animated.View>
			<Animated.View
				sharedTransitionTag={`playlist-title-large-${id}`}
				sharedTransitionStyle={titleFade}
				aria-hidden={!detail}
				pointerEvents='none'
				style={[
					{
						width: detailWidth,
						position: detail ? 'relative' : 'absolute',
						opacity: detail ? 1 : 0,
					},
					motion?.expanded,
				]}
			>
				<Text
					style={[largeStyle, isTwoPane && { textAlign: 'center' }]}
					numberOfLines={detail ? numberOfLines : 2}
				>
					{children}
				</Text>
			</Animated.View>
		</View>
	)
}

const revealCover = FadeIn.duration(180)

export function PlaylistCover({
	size,
	detailCover,
	placeholderSource,
	motion,
	...props
}: CoverProps & { motion?: { frame: ViewMotion; image: ViewMotion } }) {
	const frameStyle = [
		{
			width: size,
			height: size,
			alignItems: 'center' as const,
			justifyContent: 'center' as const,
		},
		motion?.frame,
	]

	const imageStyle = motion?.image ?? {
		transform: [{ scale: size / artworkSize }],
	}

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
				sharedTransitionTag={`playlist-cover-${props.id}`}
				sharedTransitionStyle={coverTransition}
				style={frameStyle}
			>
				<Animated.View style={imageStyle}>
					<CoverWithPlaceHolder
						cachePolicy='memory-disk'
						{...props}
						size={artworkSize}
					/>
				</Animated.View>
			</Animated.View>
			{/* 收藏夹列表只有首字。让详情图片单独参与返回过渡，缩小过程中露出下方的首字。 */}
			{placeholderSource && (
				<Animated.View
					sharedTransitionTag={`playlist-photo-${props.id}`}
					sharedTransitionStyle={coverTransition}
					style={[
						frameStyle,
						{ position: 'absolute', opacity: detailCover ? 1 : 0 },
					]}
				>
					{detailCover && (
						<Animated.View
							style={imageStyle}
							entering={revealCover}
						>
							<CoverWithPlaceHolder
								{...props}
								cover={detailCover}
								size={artworkSize}
							/>
						</Animated.View>
					)}
				</Animated.View>
			)}
		</View>
	)
}

export function PlaylistHeaderCover(props: Omit<CoverProps, 'size'>) {
	const { isCompact } = useResponsiveLayout()
	const sidebar = usePlaylistSidebar()

	return (
		<PlaylistCover
			{...props}
			size={sidebar ? 220 : isCompact ? 88 : 120}
		/>
	)
}
