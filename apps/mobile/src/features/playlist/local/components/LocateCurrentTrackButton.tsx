import type { LegendListRef } from '@legendapp/list/react-native'
import { useValue } from '@legendapp/state/react'
import type { RefObject } from 'react'
import { useEffect, useRef } from 'react'
import { StyleSheet, View } from 'react-native'

import IconButton from '@/components/common/IconButton'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import {
	usePlaylistContainsTrack,
	type usePlaylistContentsInfinite,
} from '@/hooks/queries/db/playlist'
import type { Track } from '@/types/core/media'

export function LocateCurrentTrackButton({
	store,
	playlistId,
	listRef,
	tracks,
	pageCount,
	isSortedPending,
	isSortedReady,
	hasNextPage,
	isFetchingNextPage,
	fetchNextPage,
}: {
	store: PlaylistStore
	playlistId: number
	listRef: RefObject<LegendListRef | null>
	tracks: Track[]
	pageCount: number
	isSortedPending: boolean
	isSortedReady: boolean
	hasNextPage: boolean
	isFetchingNextPage: boolean
	fetchNextPage: ReturnType<typeof usePlaylistContentsInfinite>['fetchNextPage']
}) {
	const key = useCurrentTrack()?.uniqueKey
	const { data: inPlaylist } = usePlaylistContainsTrack(playlistId, key)
	const { state$ } = store
	const visible = useValue(() => !key || state$.visibleKeys.get().includes(key))
	const searching = useValue(state$.searching)
	const target = useValue(state$.locateKey)
	const lastPage = useRef<number | null>(null)

	useEffect(() => {
		if (!target || target !== key || searching || isSortedPending) {
			lastPage.current = null

			return
		}

		// 续播需等选中的分 P 成为当前曲目，排序需等完整数据就绪。
		const index = tracks.findIndex((track) => track.uniqueKey === target)

		if (index !== -1) {
			void listRef.current?.scrollToIndex({
				index,
				animated: true,
				viewPosition: 0.5,
			})
			state$.locateKey.set(null)

			return
		}

		if (isFetchingNextPage) return

		if (isSortedReady || !hasNextPage || lastPage.current === pageCount) {
			state$.locateKey.set(null)

			return
		}

		lastPage.current = pageCount
		void fetchNextPage().catch(() => {
			if (state$.locateKey.peek() === target) state$.locateKey.set(null)
		})
	}, [
		target,
		key,
		searching,
		isSortedPending,
		isSortedReady,
		tracks,
		listRef,
		state$,
		isFetchingNextPage,
		hasNextPage,
		pageCount,
		fetchNextPage,
	])

	if (!key || !inPlaylist || searching || visible) return null

	return (
		<View style={styles.button}>
			<IconButton
				icon='crosshairs-gps'
				mode='contained'
				size={32}
				loading={target === key}
				onPress={() => state$.locateKey.set(key)}
				accessibilityLabel='定位到正在播放的歌曲'
				testID='local-playlist-scroll-to-current'
			/>
		</View>
	)
}

const styles = StyleSheet.create({
	button: { position: 'absolute', right: 16, bottom: 86 },
})
