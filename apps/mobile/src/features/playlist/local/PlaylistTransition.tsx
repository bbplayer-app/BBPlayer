import { useLocalSearchParams } from 'expo-router'
import type { ComponentProps } from 'react'
import { Text, View } from 'react-native'
import { useTheme } from 'react-native-paper'
import Animated, {
	SharedTransition,
	SharedTransitionType,
	useReducedMotion,
} from 'react-native-reanimated'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import {
	playlistPaneWidth,
	usePlaylistSidebar,
} from '@/components/layout/PlaylistDetailLayout'
import { useLibraryGrid } from '@/features/library/shared/useLibraryGrid'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'

type TitleMotion = ComponentProps<typeof Animated.Text>['style']

type ViewMotion = ComponentProps<typeof Animated.View>['style']

type CoverProps = ComponentProps<typeof CoverWithPlaceHolder>

const duration = 320
const transition = SharedTransition.duration(duration)

// 滚动时只缩放内层图片，避免滚动样式覆盖共享过渡的 transform。
const coverTransition = SharedTransition.duration(duration)
	.defaultTransitionType(SharedTransitionType.PROGRESS_ANIMATION)
	.progressAnimation((values, progress) => {
		'worklet'
		const scale = 1 + (values.targetWidth / values.currentWidth - 1) * progress
		const shift = ((values.targetWidth - values.currentWidth) / 2) * progress

		return {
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
		const fade = Math.max(0, Math.min(1, (progress - 0.32) / 0.36))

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
		single: TitleMotion
		expanded: ViewMotion
		folded: ViewMotion
		width: number
	}
	id: number
	children: string
	variant: 'titleMedium' | 'titleLarge'
	numberOfLines?: number
	wrapWidth?: number
	onWrapWidth?: (width: number) => void
}

export function PlaylistTitle({
	motion,
	id,
	variant,
	children,
	numberOfLines,
	wrapWidth,
	onWrapWidth,
}: TitleProps) {
	const { colors, fonts } = useTheme()
	const { width, isCompact, isTwoPane } = useResponsiveLayout()

	const { titleWidth, fromLibrary } = useLocalSearchParams<{
		titleWidth?: string
		fromLibrary?: string
	}>()

	const reduceMotion = useReducedMotion()
	const detail = variant === 'titleLarge'
	// 从深链接进入时没有来源宽度，仍然要为长标题提供折叠布局。
	const sourceWidth = detail ? Number(titleWidth) : wrapWidth

	const { isGrid, coverSize } = useLibraryGrid()
	const gridToSidebar = isTwoPane && isGrid

	const detailWidth = gridToSidebar
		? playlistPaneWidth(width) - 48
		: width - 48 - (isCompact ? 88 : artworkSize)

	const color = colors.onSurface
	const largeStyle = [fonts.titleLarge, { color, fontWeight: 'bold' as const }]
	const smallStyle = [fonts.titleMedium, { color }]

	// 以实际排版宽度判断放大后是否会换行，短标题保留原生字号插值。
	const wraps =
		sourceWidth !== undefined &&
		Number.isFinite(sourceWidth) &&
		sourceWidth > 0 &&
		sourceWidth <= width

	const useTwoLayouts =
		(motion && (!fromLibrary || reduceMotion)) ||
		((gridToSidebar || (wraps && !isTwoPane)) && !reduceMotion)

	if (!useTwoLayouts) {
		return (
			<Animated.Text
				sharedTransitionTag={`local-title-${id}`}
				sharedTransitionStyle={transition}
				style={[
					detail ? largeStyle : smallStyle,
					detail && { marginBottom: 8 },
					motion?.single,
					detail && isTwoPane && { textAlign: 'center' },
				]}
				numberOfLines={numberOfLines}
				onTextLayout={
					detail || isTwoPane || reduceMotion
						? undefined
						: ({ nativeEvent: { lines } }) => {
								const first = lines[0]

								if (!first) return

								const scaledWidth =
									(first.width * fonts.titleLarge.fontSize) /
									fonts.titleMedium.fontSize

								if (lines.length > 1 || scaledWidth >= detailWidth) {
									const measured = Math.ceil(
										Math.max(...lines.map((line) => line.width)),
									)

									onWrapWidth?.(measured)
								}
							}
				}
			>
				{children}
			</Animated.Text>
		)
	}

	// 两个共享节点各自锁定一种排版，交叉改变透明度，避免途中重新断行。
	return (
		<View
			style={[
				detail && { marginBottom: 8 },
				gridToSidebar && { alignItems: 'center' },
			]}
		>
			<Animated.View
				sharedTransitionTag={`local-title-small-${id}`}
				sharedTransitionStyle={titleFade}
				aria-hidden={detail}
				pointerEvents='none'
				style={[
					{
						width: gridToSidebar ? coverSize : (motion?.width ?? sourceWidth),
						position: detail ? 'absolute' : 'relative',
						opacity: detail ? 0 : 1,
					},
					motion?.folded,
				]}
			>
				<Text
					style={smallStyle}
					numberOfLines={gridToSidebar ? 2 : detail ? 1 : numberOfLines}
				>
					{children}
				</Text>
			</Animated.View>
			<Animated.View
				sharedTransitionTag={`local-title-large-${id}`}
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
					style={[largeStyle, gridToSidebar && { textAlign: 'center' }]}
					numberOfLines={detail ? numberOfLines : 2}
				>
					{children}
				</Text>
			</Animated.View>
		</View>
	)
}

export function PlaylistCover({
	size,
	motion,
	...props
}: CoverProps & { motion?: { frame: ViewMotion; image: ViewMotion } }) {
	// 固定子视图的布局尺寸，封面和渐变占位符一起缩放。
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
				sharedTransitionTag={`local-cover-${props.id}`}
				sharedTransitionStyle={coverTransition}
				style={[
					{
						width: size,
						height: size,
						alignItems: 'center',
						justifyContent: 'center',
					},
					motion?.frame,
				]}
			>
				<Animated.View
					style={
						motion?.image ?? { transform: [{ scale: size / artworkSize }] }
					}
				>
					<CoverWithPlaceHolder
						cachePolicy='memory-disk'
						{...props}
						size={artworkSize}
					/>
				</Animated.View>
			</Animated.View>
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
