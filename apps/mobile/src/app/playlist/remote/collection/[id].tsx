import { useImage } from 'expo-image'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshControl, StyleSheet, View } from 'react-native'
import { Appbar, useTheme } from 'react-native-paper'

import PlaylistDetailLayout from '@/components/layout/PlaylistDetailLayout'
import { withSharedTransition } from '@/components/navigation/withSharedTransition'
import { PlaylistError } from '@/features/playlist/remote/components/PlaylistError'
import { PlaylistHeader } from '@/features/playlist/remote/components/PlaylistHeader'
import { TrackList } from '@/features/playlist/remote/components/RemoteTrackList'
import useCheckLinkedToPlaylist from '@/features/playlist/remote/hooks/useCheckLinkedToLocalPlaylist'
import { usePlaylistMenu } from '@/features/playlist/remote/hooks/usePlaylistMenu'
import { useRemotePlaylist } from '@/features/playlist/remote/hooks/useRemotePlaylist'
import { useTrackSelection } from '@/features/playlist/remote/hooks/useTrackSelection'
import { PlaylistPageSkeleton } from '@/features/playlist/skeletons/PlaylistSkeleton'
import { usePlaylistSync } from '@/hooks/mutations/db/playlist'
import { useCollectionAllContents } from '@/hooks/queries/bilibili/favorite'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useDoubleTapScrollToTop } from '@/hooks/ui/useDoubleTapScrollToTop'
import { usePlaylistBackgroundColor } from '@/hooks/ui/usePlaylistBackgroundColor'
import { bv2av } from '@/lib/api/bilibili/utils'
import type { BilibiliMediaItemInCollection } from '@/types/apis/bilibili'
import type { BilibiliTrack, Track } from '@/types/core/media'
import { resolveBilibiliImageUrl } from '@/utils/imageUrl'
import toast from '@/utils/toast'

const mapApiItemToTrack = (
	apiItem: BilibiliMediaItemInCollection,
): BilibiliTrack => {
	return {
		id: bv2av(apiItem.bvid),
		uniqueKey: `bilibili::${apiItem.bvid}`,
		source: 'bilibili',
		title: apiItem.title,
		artist: {
			id: apiItem.upper.mid,
			name: apiItem.upper.name,
			remoteId: apiItem.upper.mid.toString(),
			source: 'bilibili',
			createdAt: new Date(apiItem.pubtime),
			updatedAt: new Date(apiItem.pubtime),
		},
		coverUrl: apiItem.cover,
		duration: apiItem.duration,
		createdAt: new Date(apiItem.pubtime),
		updatedAt: new Date(apiItem.pubtime),
		bilibiliMetadata: {
			bvid: apiItem.bvid,
			cid: null,
			isMultiPage: false,
			videoIsValid: true,
		},
	}
}

export default withSharedTransition(CollectionPage)

function CollectionPage() {
	const isListReady = useScreenTransitionReady()
	const router = useRouter()
	const { id } = useLocalSearchParams<{ id: string }>()
	const theme = useTheme()
	const { colors } = theme
	const [refreshing, setRefreshing] = useState(false)
	const linkedPlaylistId = useCheckLinkedToPlaylist(Number(id), 'collection')

	const { selected, selectMode, toggle, enterSelectMode, setSelected } =
		useTrackSelection()

	const selection = useMemo(
		() => ({
			active: selectMode,
			selected,
			toggle,
			enter: enterSelectMode,
		}),
		[selectMode, selected, toggle, enterSelectMode],
	)

	const { listRef, handleDoubleTap } = useDoubleTapScrollToTop()

	const {
		data: collectionData,
		isPending: isCollectionDataPending,
		isError: isCollectionDataError,
		refetch,
	} = useCollectionAllContents(Number(id))

	const tracks = useMemo(
		() => collectionData?.medias?.map(mapApiItemToTrack) ?? [],
		[collectionData],
	)

	const coverRef = useImage(
		resolveBilibiliImageUrl(collectionData?.info?.cover) ?? '',
		{
			onError: () => void 0,
		},
	)

	const {
		backgroundColor,
		primaryButtonColor,
		primaryButtonTextColor,
		secondaryButtonContainerColor,
		secondaryButtonIconColor,
	} = usePlaylistBackgroundColor(coverRef, theme.dark, colors.background)

	const { playTrack } = useRemotePlaylist()
	const openModal = useModalStore((state) => state.open)

	const trackMenuItems = usePlaylistMenu(playTrack)

	const { mutate: syncCollection } = usePlaylistSync()

	const handleSync = useCallback(() => {
		const toastId = 'sync-playlist'
		toast.show('同步中...', { id: toastId, duration: Infinity })
		setRefreshing(true)
		syncCollection(
			{
				remoteSyncId: Number(id),
				type: 'collection',
				toastId,
			},
			{
				onSuccess: (localId) => {
					if (!localId) return
					router.replace({
						pathname: '/playlist/local/[id]',
						params: { id: String(localId) },
					})
				},
			},
		)
		setRefreshing(false)
	}, [id, router, syncCollection])

	useEffect(() => {
		if (typeof id !== 'string') {
			router.replace('/+not-found')
		}
	}, [id, router])

	if (typeof id !== 'string') {
		return null
	}

	if (isCollectionDataPending || !isListReady) {
		return <PlaylistPageSkeleton animate={isListReady} />
	}

	if (isCollectionDataError) {
		return (
			<PlaylistError
				text='加载收藏夹内容失败'
				onRetry={refetch}
			/>
		)
	}

	return (
		<View style={[styles.container, { backgroundColor }]}>
			<Appbar.Header
				elevated
				style={{ backgroundColor: 'transparent' }}
			>
				<Appbar.Content
					title={
						selectMode
							? `已选择\u2009${selected.size}\u2009首`
							: collectionData.info.title
					}
					onPress={handleDoubleTap}
				/>
				{selectMode ? (
					<>
						<Appbar.Action
							testID='remote-playlist-select-all'
							icon='select-all'
							onPress={() => setSelected(new Set(tracks.map((t) => t.id)))}
						/>
						<Appbar.Action
							testID='remote-playlist-invert-selection'
							icon='select-compare'
							onPress={() =>
								setSelected(
									new Set(
										tracks.filter((t) => !selected.has(t.id)).map((t) => t.id),
									),
								)
							}
						/>
						<Appbar.Action
							testID='remote-playlist-batch-add'
							icon='playlist-plus'
							onPress={() => {
								const payloads = []

								for (const selectedId of selected) {
									const track = tracks.find((t) => t.id === selectedId)

									if (track) {
										payloads.push({
											track: track as Track,
											artist: track.artist!,
										})
									}
								}

								openModal('BatchAddTracksToLocalPlaylist', {
									payloads,
								})
							}}
						/>
					</>
				) : (
					<Appbar.BackAction onPress={() => router.back()} />
				)}
			</Appbar.Header>

			<PlaylistDetailLayout
				header={
					<PlaylistHeader
						cover={coverRef ?? undefined}
						title={collectionData.info.title}
						subtitles={`${collectionData.info.upper.name}\u2009•\u2009${collectionData.info.media_count}\u2009首歌曲`}
						description={collectionData.info.intro}
						onClickMainButton={handleSync}
						mainButtonIcon={'sync'}
						linkedPlaylistId={linkedPlaylistId}
						id={id}
						primaryButtonColor={primaryButtonColor}
						primaryButtonTextColor={primaryButtonTextColor}
						secondaryButtonContainerColor={secondaryButtonContainerColor}
						secondaryButtonIconColor={secondaryButtonIconColor}
					/>
				}
			>
				{(listHeader) => (
					<TrackList
						listRef={listRef}
						tracks={tracks}
						playTrack={playTrack}
						trackMenuItems={trackMenuItems}
						selection={selection}
						ListHeaderComponent={listHeader}
						refreshControl={
							<RefreshControl
								refreshing={refreshing}
								onRefresh={async () => {
									setRefreshing(true)
									await refetch()
									setRefreshing(false)
								}}
								colors={[colors.primary]}
							/>
						}
					/>
				)}
			</PlaylistDetailLayout>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
})
