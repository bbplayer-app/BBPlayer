import type { LegendListRef } from '@legendapp/list/react-native'
import { useValue } from '@legendapp/state/react'
import type { RefObject } from 'react'
import { useCallback, useLayoutEffect, useRef } from 'react'
import type {
	NativeScrollEvent,
	NativeSyntheticEvent,
	ViewInstance,
} from 'react-native'
import { useAnimatedStyle, useSharedValue } from 'react-native-reanimated'

import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import type { Track } from '@/types/core/media'
import * as Haptics from '@/utils/haptics'

const SELECT_MODE_ITEM_HEIGHT = 69
const EDGE_ZONE = 80
const SCROLL_SPEED = 8

interface PlaylistReorderOptions {
	store: PlaylistStore
	enabled: boolean
	listRef: RefObject<LegendListRef | null>
	tracks: readonly Track[]
	sortKeys: readonly string[]
	nextPageFirstSortKey?: string | null
	playlistId: number
	reorderTrack: (params: {
		playlistId: number
		trackId: number
		prevSortKey: string | null
		nextSortKey: string | null
	}) => void
}

export function usePlaylistReorder({
	store,
	enabled,
	listRef,
	tracks,
	sortKeys,
	nextPageFirstSortKey,
	playlistId,
	reorderTrack,
}: PlaylistReorderOptions) {
	const { state$ } = store
	const dragging = useValue(state$.dragging)
	const draggedTrack = dragging ? tracks[dragging.trackIndex] : null
	const ghostY = useSharedValue(0)

	const ghostAnimatedStyle = useAnimatedStyle(() => ({
		transform: [{ translateY: ghostY.value }],
	}))

	const listContainerRef = useRef<ViewInstance>(null)
	const containerTopRef = useRef(0)
	const containerHeightRef = useRef(0)
	const scrollOffsetRef = useRef(0)
	const dragOriginRef = useRef(0)
	const fingerYRef = useRef(0)
	const scrollDeltaRef = useRef(0)
	const autoScrollRef = useRef<ReturnType<typeof setInterval> | null>(null)

	const stopAutoScroll = useCallback(() => {
		if (autoScrollRef.current === null) return
		clearInterval(autoScrollRef.current)
		autoScrollRef.current = null
	}, [])

	const cancelDrag = useCallback(() => {
		stopAutoScroll()
		state$.insertAfterIndex.set(null)
		state$.dragging.set(null)
	}, [state$, stopAutoScroll])

	useLayoutEffect(() => {
		return cancelDrag
	}, [cancelDrag, enabled, playlistId])

	useLayoutEffect(() => {
		if (dragging && draggedTrack?.id !== dragging.trackId) cancelDrag()
	}, [dragging, draggedTrack, cancelDrag])

	const startAutoScroll = useCallback(
		(delta: number) => {
			scrollDeltaRef.current = delta

			if (autoScrollRef.current !== null) return

			const timer = setInterval(() => {
				const list = listRef.current

				if (!list || !state$.dragging.peek()) {
					stopAutoScroll()

					return
				}

				const offset = Math.max(
					0,
					scrollOffsetRef.current + scrollDeltaRef.current,
				)

				if (offset === scrollOffsetRef.current) return
				void list.scrollToOffset({ offset, animated: false }).catch(() => {
					if (autoScrollRef.current === timer) stopAutoScroll()
				})
			}, 16)

			autoScrollRef.current = timer
		},
		[listRef, state$, stopAutoScroll],
	)

	const updateInsertion = useCallback(() => {
		const hoverY =
			fingerYRef.current + scrollOffsetRef.current - dragOriginRef.current

		// 越过一行的中点后插到该行下方，-1 表示插到首行之前。
		const index = Math.round(hoverY / SELECT_MODE_ITEM_HEIGHT) - 1
		const after = Math.max(-1, Math.min(index, tracks.length - 1))

		if (state$.insertAfterIndex.peek() !== after) {
			state$.insertAfterIndex.set(after)
		}
	}, [state$, tracks.length])

	const onScroll = useCallback(
		(event: NativeSyntheticEvent<NativeScrollEvent>) => {
			scrollOffsetRef.current = event.nativeEvent.contentOffset.y

			// 手指停在边缘时，按列表实际滚动距离更新插入线。
			if (state$.dragging.peek()) updateInsertion()
		},
		[state$, updateInsertion],
	)

	const handleDragUpdate = useCallback(
		(absoluteY: number) => {
			if (!enabled || !state$.dragging.peek()) return
			fingerYRef.current = absoluteY
			const y = absoluteY - containerTopRef.current
			ghostY.set(y - SELECT_MODE_ITEM_HEIGHT / 2)
			updateInsertion()

			const height = containerHeightRef.current
			const edge = Math.min(EDGE_ZONE, height / 2)

			if (height > 0 && y < edge) startAutoScroll(-SCROLL_SPEED)
			else if (height > 0 && y > height - edge) startAutoScroll(SCROLL_SPEED)
			else stopAutoScroll()
		},
		[enabled, state$, ghostY, updateInsertion, startAutoScroll, stopAutoScroll],
	)

	const onListLayout = useCallback(() => {
		listContainerRef.current?.measureInWindow((_x, y, _width, height) => {
			containerTopRef.current = y
			containerHeightRef.current = height
			handleDragUpdate(fingerYRef.current)
		})
	}, [handleDragUpdate])

	const handleDragStart = useCallback(
		(trackIndex: number, trackId: number, absoluteY: number) => {
			if (!enabled || tracks[trackIndex]?.id !== trackId) return
			void Haptics.performHaptics(Haptics.AndroidHaptics.Long_Press)
			dragOriginRef.current =
				absoluteY +
				scrollOffsetRef.current -
				trackIndex * SELECT_MODE_ITEM_HEIGHT
			state$.dragging.set({ trackIndex, trackId })
			handleDragUpdate(absoluteY)
		},
		[enabled, tracks, state$, handleDragUpdate],
	)

	const handleDragEnd = useCallback(
		(canceled = false) => {
			const source = state$.dragging.peek()
			const after = state$.insertAfterIndex.peek()
			cancelDrag()

			if (canceled || !enabled || !source || after === null) return
			const { trackIndex, trackId } = source

			if (
				tracks[trackIndex]?.id !== trackId ||
				tracks.length !== sortKeys.length
			)
				return

			if (after < -1 || after >= tracks.length) return

			if (after === trackIndex - 1 || after === trackIndex) return

			// 降序展示，插入线下方的 key 较小。末行下方跨页取下一页首项。
			reorderTrack({
				playlistId,
				trackId,
				prevSortKey: sortKeys[after + 1] ?? nextPageFirstSortKey ?? null,
				nextSortKey: sortKeys[after] ?? null,
			})
		},
		[
			state$,
			cancelDrag,
			enabled,
			tracks,
			sortKeys,
			nextPageFirstSortKey,
			reorderTrack,
			playlistId,
		],
	)

	return {
		listContainerRef,
		onListLayout,
		onScroll,
		handleDragStart,
		handleDragUpdate,
		handleDragEnd,
		ghostAnimatedStyle,
		draggedTrack,
		dragging,
	}
}
