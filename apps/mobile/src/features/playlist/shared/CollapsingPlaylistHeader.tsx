import type { LegendListRef } from '@legendapp/list/react-native'
import { useObservable, useValue } from '@legendapp/state/react'
import type { ImageRef } from 'expo-image'
import type { RefObject } from 'react'
import { useState } from 'react'
import type {
	LayoutChangeEvent,
	NativeScrollEvent,
	NativeSyntheticEvent,
} from 'react-native'
import { View } from 'react-native'
import { useTheme } from 'react-native-paper'
import Animated, {
	clamp,
	useAnimatedReaction,
	useAnimatedStyle,
	useDerivedValue,
	useSharedValue,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'

import {
	artworkSize,
	PlaylistCover,
	PlaylistTitle,
} from '@/features/playlist/shared/PlaylistTransition'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'

export interface PlaylistArtwork {
	id: number | string
	title: string
	coverUrl?: string | ImageRef | null
	detailCover?: ImageRef | null
	placeholderSource?: boolean
}

const collapsedSize = 36
export const appBarHeight = 64

export function usePlaylistCollapse(listRef: RefObject<LegendListRef | null>) {
	const { isCompact, isTwoPane } = useResponsiveLayout()
	const size = isCompact ? 88 : artworkSize
	const titleHeight$ = useObservable(36)
	const showFullTitle$ = useObservable(false)
	const barX = useSharedValue(0)
	const barWidth$ = useObservable(0)
	const scrollOffset = useSharedValue(0)
	const searchHeight = useSharedValue(0)
	const viewport = useSharedValue(0)
	const content = useSharedValue(0)

	// 短歌单也能在列表底部完成折叠。
	const distance = useDerivedValue(() => {
		const available = content.value - viewport.value

		return available > 0 ? Math.min(size + 16, available) : size + 16
	})

	const progress = useDerivedValue(() =>
		clamp(scrollOffset.value / distance.value, 0, 1),
	)

	function snap({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) {
		const offset = nativeEvent.contentOffset.y

		const limit = Math.min(
			size + 16,
			nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height,
		)

		if (isTwoPane || offset <= 1 || offset >= limit - 1) return

		void listRef.current?.scrollToOffset({
			offset: offset < limit / 2 ? 0 : limit,
			animated: true,
		})
	}

	function measureBar({ nativeEvent: { layout } }: LayoutChangeEvent) {
		barX.set(layout.x)
		barWidth$.set(layout.width)
	}

	return {
		size,
		scrollOffset,
		progress,
		searchHeight,
		barX,
		barWidth$,
		measureBar,
		titleHeight$,
		showFullTitle$,
		listProps: {
			onLayout: (event: LayoutChangeEvent) =>
				viewport.set(event.nativeEvent.layout.height),
			onContentSizeChange: (_width: number, height: number) =>
				content.set(height),
			onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
				// 慢拖松手立即吸附，快速甩动交给惯性滚动结束事件处理。
				if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.5) snap(event)
			},
			onMomentumScrollEnd: snap,
		},
	}
}

export type PlaylistCollapse = ReturnType<typeof usePlaylistCollapse>

// 与列表顶部同原点。保留列表内的点击区域，让封面和标题上的手势仍由列表处理。
export function CollapsingPlaylistHeader({
	collapse,
	playlist,
	coverRef,
	selecting,
}: {
	collapse: PlaylistCollapse
	playlist: PlaylistArtwork
	coverRef?: ImageRef | null
	selecting: boolean
}) {
	const {
		size,
		progress,
		scrollOffset,
		searchHeight,
		barX,
		barWidth$,
		showFullTitle$,
		titleHeight$,
	} = collapse

	const { width, fontScale } = useResponsiveLayout()

	const {
		fonts: { titleMedium },
	} = useTheme()

	const { left, right } = useSafeAreaInsets()
	const targetX = useDerivedValue(() => barX.value + Math.max(left, right) + 4)
	const showFullTitle = useValue(showFullTitle$)

	const offset = useDerivedValue(
		() =>
			-Math.min(0, scrollOffset.value) -
			progress.value * (appBarHeight / 2 + searchHeight.value),
	)

	// 返回时共享元素取原生布局坐标。平移外层 transform 会使过渡从展开位置开始。
	const coverPosition = useAnimatedStyle(() => ({
		left:
			16 + progress.value * (targetX.value + collapsedSize / 2 - 16 - size / 2),
		top: 16 + offset.value - progress.value * (16 + size / 2),
	}))

	const coverSize = useDerivedValue(
		() => size + (collapsedSize - size) * progress.value,
	)

	const frame = useAnimatedStyle(() => ({
		width: coverSize.value,
		height: coverSize.value,
	}))

	const image = useAnimatedStyle(() => ({
		transform: [{ scale: coverSize.value / artworkSize }],
	}))

	const titleStyle = useAnimatedStyle(() => ({
		left:
			size +
			32 +
			progress.value * (targetX.value + collapsedSize + 12 - size - 32),
		top:
			24 +
			offset.value -
			progress.value * (24 + (titleMedium.lineHeight * fontScale) / 2),
	}))

	const [inBar, setInBar] = useState(false)

	// 小标题仍透明时切换排版，展开返回时复用音乐库的换行，折叠后只显示一行。
	useAnimatedReaction(
		() => progress.value > 0.2,
		(next, previous) => {
			if (next !== previous) scheduleOnRN(setInBar, next)
		},
	)

	const foldedWidth = useValue(() =>
		inBar ? Math.max(0, barWidth$.get() - collapsedSize - 20) : undefined,
	)

	const fade = useDerivedValue(() =>
		clamp((progress.value - 0.42) / 0.26, 0, 1),
	)

	const folded = useAnimatedStyle(() => ({ opacity: fade.value }))
	const expanded = useAnimatedStyle(() => ({ opacity: 1 - fade.value }))

	const visibility = useAnimatedStyle(() => ({
		opacity: selecting ? clamp(1 - progress.value * 2, 0, 1) : 1,
	}))

	return (
		<Animated.View
			pointerEvents='none'
			aria-hidden
			style={[
				{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 4 },
				visibility,
			]}
		>
			<Animated.View style={[{ position: 'absolute' }, coverPosition]}>
				<PlaylistCover
					size={size}
					motion={{ frame, image }}
					id={playlist.id}
					title={playlist.title}
					cover={coverRef ?? playlist.coverUrl}
					detailCover={playlist.detailCover}
					placeholderSource={playlist.placeholderSource}
				/>
			</Animated.View>
			<Animated.View
				style={[{ position: 'absolute', width: width - size - 48 }, titleStyle]}
			>
				<View
					onLayout={(event) =>
						titleHeight$.set(event.nativeEvent.layout.height)
					}
				>
					<PlaylistTitle
						variant='titleLarge'
						libraryLineLimit={playlist.placeholderSource ? 1 : undefined}
						id={playlist.id}
						numberOfLines={showFullTitle ? undefined : 2}
						motion={{ expanded, folded, width: foldedWidth }}
					>
						{playlist.title}
					</PlaylistTitle>
				</View>
			</Animated.View>
		</Animated.View>
	)
}
