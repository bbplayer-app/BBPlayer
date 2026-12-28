import { Orpheus } from '@bbplayer/orpheus'
import { Icon } from '@expo/ui'
import { useValue } from '@legendapp/state/react'
import type { TrueSheet } from '@lodev09/react-native-true-sheet'
import { and, eq } from 'drizzle-orm'
import { useImage } from 'expo-image'
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Appbar, MD3Theme, Text, useTheme } from 'react-native-paper'
import { Searchbar as SearchBar } from 'react-native-paper'
import Animated, {
	SharedTransitionBoundary,
	useAnimatedStyle,
	withTiming,
} from 'react-native-reanimated'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import { MenuView } from '@/components/common/FunctionalMenu'
import PlaylistDetailLayout from '@/components/layout/PlaylistDetailLayout'
import { alert } from '@/components/modals/AlertModal'
import {
	appBarHeight,
	CollapsingPlaylistHeader,
	usePlaylistCollapse,
	type PlaylistCollapse,
} from '@/features/playlist/local/components/CollapsingPlaylistHeader'
import { PlaylistHeader } from '@/features/playlist/local/components/LocalPlaylistHeader'
import { TrackListItem } from '@/features/playlist/local/components/LocalPlaylistItem'
import { LocalTrackList } from '@/features/playlist/local/components/LocalTrackList'
import { LocateCurrentTrackButton } from '@/features/playlist/local/components/LocateCurrentTrackButton'
import { PlaylistError } from '@/features/playlist/local/components/PlaylistError'
import { PlaylistPlayerPreferenceDialog } from '@/features/playlist/local/components/PlaylistPlayerPreferenceDialog'
import { PlaylistSelectionBar } from '@/features/playlist/local/components/PlaylistSelectionBar'
import { SharedPlaylistMembersSheet } from '@/features/playlist/local/components/SharedPlaylistMembersSheet'
import { SyncFailuresSheet } from '@/features/playlist/local/components/SyncFailuresSheet'
import { useLocalPlaylistMenu } from '@/features/playlist/local/hooks/useLocalPlaylistMenu'
import { useLocalPlaylistPlayer } from '@/features/playlist/local/hooks/useLocalPlaylistPlayer'
import { usePlaylistData } from '@/features/playlist/local/hooks/usePlaylistData'
import {
	type PlaylistDetail,
	usePlaylistDetail,
} from '@/features/playlist/local/hooks/usePlaylistDetail'
import { usePlaylistReorder } from '@/features/playlist/local/hooks/usePlaylistReorder'
import {
	DEFAULT_PLAYLIST_SORT,
	getPlaylistSortId,
	getPlaylistSortLabel,
	isCustomSort,
	PLAYLIST_SORT_OPTIONS,
} from '@/features/playlist/local/sort'
import {
	createPlaylistStore,
	type PlaylistStore,
} from '@/features/playlist/local/stores/playlistStore'
import { useMultiPageResume } from '@/features/playlist/resume/useMultiPageResume'
import {
	PlaylistPageSkeleton,
	TrackListItemSkeletonGroup,
} from '@/features/playlist/skeletons/PlaylistSkeleton'
import {
	useBatchDeleteTracksFromLocalPlaylist,
	useDeletePlaylist,
	useEditPlaylistMetadata,
	usePullSharedPlaylist,
	usePlaylistSync,
	useReorderLocalPlaylistTrack,
} from '@/hooks/mutations/db/playlist'
import { useSharedPlaylistMembers } from '@/hooks/queries/sharedPlaylistMembers'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import useAppStore from '@/hooks/stores/useAppStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useDoubleTapScrollToTop } from '@/hooks/ui/useDoubleTapScrollToTop'
import { type MenuBuilder, useMenuActions } from '@/hooks/ui/useMenuActions'
import { usePlaylistBackgroundColor } from '@/hooks/ui/usePlaylistBackgroundColor'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import db from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { useLiveQuery } from '@/lib/db/useLiveQuery'
import { CustomError } from '@/lib/errors'
import { playlistService } from '@/lib/services/playlistService'
import { toastAndLogError } from '@/utils/error-handling'
import { resolveBilibiliImageUrl } from '@/utils/imageUrl'
import toast from '@/utils/toast'

const SORT_ICON = Icon.select({
	ios: 'arrow.up.and.down.text.horizontal',
	android: import('@expo/material-symbols/sort.xml'),
})

const REORDER_ICON = Icon.select({
	ios: 'line.3.horizontal',
	android: import('@expo/material-symbols/drag_handle.xml'),
})

const EDIT_ICON = Icon.select({
	ios: 'pencil',
	android: import('@expo/material-symbols/edit.xml'),
})

const ADD_ICON = Icon.select({
	ios: 'plus',
	android: import('@expo/material-symbols/add.xml'),
})

const SYNC_ICON = Icon.select({
	ios: 'arrow.triangle.2.circlepath',
	android: import('@expo/material-symbols/sync.xml'),
})

const SHARE_ICON = Icon.select({
	ios: 'square.and.arrow.up',
	android: import('@expo/material-symbols/share.xml'),
})

const LINK_ICON = Icon.select({
	ios: 'link',
	android: import('@expo/material-symbols/link.xml'),
})

const DELETE_ICON = Icon.select({
	ios: 'trash',
	android: import('@expo/material-symbols/delete.xml'),
})

const PIN_ICON = Icon.select({
	ios: 'pin.fill',
	android: import('@expo/material-symbols/keep.xml'),
})

const UNPIN_ICON = Icon.select({
	ios: 'pin',
	android: import('@expo/material-symbols/keep_off.xml'),
})

const PREFERRED_ICON = Icon.select({
	ios: 'headphones',
	android: import('@expo/material-symbols/headphones.xml'),
})

const viewabilityConfig = { itemVisiblePercentThreshold: 50 }

function PlaylistSearchBar({
	store,
	height,
}: {
	store: PlaylistStore
	height: PlaylistCollapse['searchHeight']
}) {
	const searching = useValue(store.state$.searching)
	const query = useValue(store.state$.query)

	useEffect(() => {
		height.set(withTiming(searching ? 72 : 0, { duration: 180 }))
	}, [height, searching])
	const style = useAnimatedStyle(() => ({ height: height.value }))

	return (
		<Animated.View style={[styles.searchbarContainer, style]}>
			<SearchBar
				placeholder='搜索歌曲'
				onChangeText={store.setQuery}
				value={query}
			/>
		</Animated.View>
	)
}

const SCOPE = 'UI.Playlist.Local'

const deletePlaylistDialogPrompt = (
	playlistMetadata: Pick<PlaylistDetail, 'shareId' | 'shareRole'>,
	colors: MD3Theme['colors'],
) => {
	if (!playlistMetadata || playlistMetadata.shareId === null)
		return '确定要删除此播放列表吗？'

	switch (playlistMetadata?.shareRole) {
		case 'owner':
			return (
				<>
					<Text>确定要删除此播放列表吗？</Text>
					<Text style={{ color: colors.error }}>
						同时所有订阅过该播放列表的人也会失去访问权限。
					</Text>
				</>
			)
		case 'editor':
			return (
				<>
					<Text>确定要删除此播放列表吗？</Text>
					<Text style={{ color: colors.error }}>
						同时你也会失去访问权限，下次需要由共享歌单的人再次邀请。
					</Text>
				</>
			)
		case 'subscriber':
			return (
				<>
					<Text>确定要删除此播放列表吗？</Text>
					<Text style={{ color: colors.error }}>
						同时你也会失去访问权限，下次需要由共享歌单的人再次邀请。
					</Text>
				</>
			)
	}

	return <Text>确定要删除此播放列表吗？</Text>
}

export default function LocalPlaylistPage() {
	const focused = useIsFocused()

	return (
		<SharedTransitionBoundary isActive={focused}>
			<LocalPlaylistPageScreen />
		</SharedTransitionBoundary>
	)
}

function LocalPlaylistPageScreen() {
	const { id, fromLibrary } = useLocalSearchParams<{
		id: string
		fromLibrary?: string
	}>()

	const router = useRouter()

	const {
		playlist,
		contents,
		sort,
		setSort,
		transitionReady,
		isError,
		isMissing,
	} = usePlaylistDetail(Number(id), fromLibrary === '1')

	useEffect(() => {
		if (!isMissing) return
		toast.error('播放列表不存在或已被删除')

		if (router.canGoBack()) router.back()
		else router.replace('/(tabs)')
	}, [isMissing, router])

	if (typeof id !== 'string') return null

	if (isError) return <PlaylistError text='加载播放列表内容失败' />

	if (!playlist) return <PlaylistPageSkeleton animate={transitionReady} />

	return (
		<LocalPlaylistContent
			key={id}
			id={id}
			contents={contents}
			sort={sort}
			setSort={setSort}
			playlistMetadata={playlist}
		/>
	)
}

function LocalPlaylistContent({
	id,
	sort,
	setSort,
	contents,
	playlistMetadata,
}: {
	id: string
	sort: ReturnType<typeof usePlaylistDetail>['sort']
	setSort: ReturnType<typeof usePlaylistDetail>['setSort']
	contents: ReturnType<typeof usePlaylistDetail>['contents']
	playlistMetadata: PlaylistDetail
}) {
	const loading = !contents
	const isSorted = !isCustomSort(sort)
	const theme = useTheme()
	const { colors } = theme
	const [playerPreferenceVisible, setPlayerPreferenceVisible] = useState(false)
	const router = useRouter()
	const bbplayerToken = useAppStore((state) => state.bbplayerToken)
	const [store] = useState(createPlaylistStore)
	const { state$ } = store
	const selectMode = useValue(state$.selecting)
	const isMultiPage = playlistMetadata.type === 'multi_page'

	const {
		startSearch,
		isStale,
		allLoadedSortKeys,
		allPlaylistTracks,
		isOffline,
		playableOfflineKeys,
		downloadStatus,
		finalPlaylistData,
	} = usePlaylistData(Number(id), contents?.data, isMultiPage, store, sort)

	const { listRef, handleDoubleTap } = useDoubleTapScrollToTop()
	const { isTwoPane } = useResponsiveLayout()
	const collapse = usePlaylistCollapse(listRef)

	const membersSheetRef = useRef<TrueSheet>(null)
	const syncFailuresSheetRef = useRef<TrueSheet>(null)
	const [membersSheetMounted, setMembersSheetMounted] = useState(false)

	const [syncFailuresSheetMounted, setSyncFailuresSheetMounted] =
		useState(false)

	const setMembersSheetRef = useCallback((sheet: TrueSheet | null) => {
		membersSheetRef.current = sheet

		if (sheet) void sheet.present()
	}, [])

	const setSyncFailuresSheetRef = useCallback((sheet: TrueSheet | null) => {
		syncFailuresSheetRef.current = sheet

		if (sheet) void sheet.present()
	}, [])

	const openModal = useModalStore((state) => state.open)

	const shareMembers = useSharedPlaylistMembers(playlistMetadata?.shareId)
	const isSharedSubscriber = playlistMetadata?.shareRole === 'subscriber'
	const isSharedLoggedOut = !!playlistMetadata?.shareId && !bbplayerToken

	const coverRef = useImage(
		resolveBilibiliImageUrl(playlistMetadata?.coverUrl) ?? '',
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

	const { mutate: syncPlaylist } = usePlaylistSync()
	const { mutate: deletePlaylist } = useDeletePlaylist()
	const { mutate: editPlaylistMetadata } = useEditPlaylistMetadata()

	const { mutate: deleteTrackFromLocalPlaylist } =
		useBatchDeleteTracksFromLocalPlaylist()

	const { mutate: reorderTrack } = useReorderLocalPlaylistTrack()

	const { mutate: pullSharedPlaylist, isPending: isPullingShared } =
		usePullSharedPlaylist()

	const presentMembersSheet = useCallback(() => {
		if (membersSheetRef.current) {
			void membersSheetRef.current.present()

			return
		}

		setMembersSheetMounted(true)
	}, [])

	const presentSyncFailuresSheet = useCallback(() => {
		if (syncFailuresSheetRef.current) {
			void syncFailuresSheetRef.current.present()

			return
		}

		setSyncFailuresSheetMounted(true)
	}, [])

	const handlePressShareMember = () => {
		if (isSharedLoggedOut) {
			toast.error('登陆 BBPlayer 账号后才能查看共享成员')

			return
		}

		if (playlistMetadata?.shareId) {
			presentMembersSheet()
		}
	}

	const onClickDeletePlaylist = () => {
		deletePlaylist(
			{ playlistId: Number(id) },
			{ onSuccess: () => router.back() },
		)
	}

	const handleSync = () => {
		if (!playlistMetadata || !playlistMetadata.remoteSyncId) {
			toast.error(
				'无法同步，因为未找到播放列表元数据或\u2009remoteSyncId\u2009为空',
			)

			return
		}

		if (playlistMetadata.type === 'favorite') {
			const { expandMultiPageOnSync } = useAppStore.getState().settings

			if (expandMultiPageOnSync === null) {
				openModal('SyncOptions', {
					favoriteId: playlistMetadata.remoteSyncId,
				})

				return
			}

			openModal(
				'PlaylistSyncProgress',
				{
					remoteId: playlistMetadata.remoteSyncId,
					type: 'favorite',
					expandMultiPage: expandMultiPageOnSync,
				},
				{ dismissible: false },
			)

			return
		}

		if (playlistMetadata.type === 'series') {
			openModal(
				'PlaylistSyncProgress',
				{
					remoteId: playlistMetadata.remoteSyncId,
					type: 'series',
				},
				{ dismissible: false },
			)

			return
		}

		const toastId = 'sync-playlist'
		toast.show('同步中...', { id: toastId, duration: Infinity })
		syncPlaylist({
			remoteSyncId: playlistMetadata.remoteSyncId,
			type: playlistMetadata.type,
			toastId,
		})
	}

	const { playAll, handleTrackPress } = useLocalPlaylistPlayer(
		Number(id),
		isOffline,
		playableOfflineKeys,
		sort,
	)

	// 完整歌单是自定义顺序，也就是同步时的分 P 顺序，按它数第几 P、找下一 P，不受页面排序影响
	const multiPageParts = useMemo(
		() =>
			isMultiPage
				? (allPlaylistTracks ?? []).filter(
						(track) => track.source === 'bilibili',
					)
				: [],
		[isMultiPage, allPlaylistTracks],
	)

	const { resumePart, isResumePartInPlayer, resumeCard } = useMultiPageResume(
		multiPageParts[0]?.bilibiliMetadata.bvid,
		multiPageParts,
	)

	const handleResume = useCallback(() => {
		if (!resumePart) return

		// 播放器里暂停着的就是这一 P：接着放，不再重新加队列
		if (isResumePartInPlayer) {
			void Orpheus.play()
		} else {
			// 和播放全部一样把整个列表放进队列，从这一 P 开始，后面的分 P 接着放
			void playAll(resumePart.uniqueKey)
		}

		state$.locateKey.set(resumePart.uniqueKey)
	}, [resumePart, isResumePartInPlayer, playAll, state$])

	const pullingIcon = useMemo(
		() => () => (
			<ActivityIndicator
				size='small'
				color={colors.primary}
			/>
		),
		[colors.primary],
	)

	const deleteTrack = (trackId: number) => {
		deleteTrackFromLocalPlaylist({
			trackIds: [trackId],
			playlistId: Number(id),
		})
	}

	const trackMenuItems = useLocalPlaylistMenu({
		deleteTrack,
		openAddToPlaylistModal: (track) =>
			openModal('UpdateTrackLocalPlaylists', { track }),
		openEditTrackModal: (track) => openModal('EditTrackMetadata', { track }),
		playlist: playlistMetadata,
		isReadOnly: isSharedSubscriber,
	})

	const clearInvalidVideos = async () => {
		const tracksResult = await playlistService.getPlaylistTracks(Number(id))

		if (tracksResult.isErr()) {
			toastAndLogError('获取播放列表歌曲失败', tracksResult.error, SCOPE)

			return
		}

		const invalidTrackIds = tracksResult.value
			.filter(
				(track) =>
					track.source === 'bilibili' && !track.bilibiliMetadata.videoIsValid,
			)
			.map((track) => track.id)

		if (invalidTrackIds.length === 0) {
			toast.info('没有需要清除的失效视频')

			return
		}

		deleteTrackFromLocalPlaylist({
			trackIds: invalidTrackIds,
			playlistId: Number(id),
		})
	}

	/** 防止重复处理共享歌单被删除的场景 */
	const handledRemoteDeletionRef = useRef(false)

	useEffect(() => {
		handledRemoteDeletionRef.current = false
	}, [id])

	useEffect(() => {
		if (typeof id !== 'string') {
			router.replace('/+not-found')
		}
	}, [id, router])

	usePreventRemove(startSearch || selectMode, () => {
		if (startSearch) state$.searching.set(false)

		if (selectMode) store.exitSelection()
	})

	useEffect(() => {
		if (typeof id !== 'string') return

		if (loading || !playlistMetadata.shareId || !playlistMetadata.shareRole)
			return

		if (isOffline) return

		if (!bbplayerToken) return
		pullSharedPlaylist(
			{ playlistId: Number(id) },
			{
				onError: (error) => {
					if (
						handledRemoteDeletionRef.current ||
						!(error instanceof CustomError) ||
						error.type !== 'SharedPlaylistDeleted'
					) {
						return
					}

					handledRemoteDeletionRef.current = true
					toast.error('共享者已删除该歌单，已为你移除本地副本')
					deletePlaylist(
						{ playlistId: Number(id) },
						{ onSuccess: () => router.back() },
					)
				},
			},
		)
	}, [
		id,
		loading,
		isOffline,
		playlistMetadata?.shareId,
		playlistMetadata?.shareRole,
		bbplayerToken,
		handledRemoteDeletionRef,
		deletePlaylist,
		router,
		pullSharedPlaylist,
	])

	const { data: syncFailures } = useLiveQuery(
		schema.playlistSyncQueue,
		db
			.select({ id: schema.playlistSyncQueue.id })
			.from(schema.playlistSyncQueue)
			.where(
				and(
					eq(schema.playlistSyncQueue.playlistId, playlistMetadata?.id ?? -1),
					eq(schema.playlistSyncQueue.status, 'failed'),
				),
			)
			.limit(1),
		[playlistMetadata?.id],
	)

	const hasSyncFailures =
		!!playlistMetadata?.shareId && (syncFailures?.length ?? 0) > 0

	const canDragReorder =
		selectMode &&
		playlistMetadata.type === 'local' &&
		!startSearch &&
		!isSorted &&
		!isSharedSubscriber

	const {
		listContainerRef,
		onListLayout,
		onScroll,
		handleDragStart,
		handleDragUpdate,
		handleDragEnd,
		ghostAnimatedStyle,
		draggedTrack,
		dragging,
	} = usePlaylistReorder({
		store,
		enabled: canDragReorder,
		listRef,
		tracks: finalPlaylistData,
		sortKeys: allLoadedSortKeys,
		nextPageFirstSortKey: contents?.hasNextPage
			? contents.data.pages.at(-1)?.nextPageFirstSortKey
			: null,
		playlistId: Number(id),
		reorderTrack,
	})

	const menuActions = useMenuActions(addPlaylistMenuItems)

	function addPlaylistMenuItems(menu: MenuBuilder) {
		const isLocal = playlistMetadata.type === 'local'

		menu.add({
			title: '播放器偏好',
			image: PREFERRED_ICON,
			onPress: () => setPlayerPreferenceVisible(true),
		})

		menu.add({
			title: '排序方式',
			image: SORT_ICON,
			subactions: PLAYLIST_SORT_OPTIONS.map((option) => ({
				id: `sort.${getPlaylistSortId(option)}`,
				title: getPlaylistSortLabel(option),
				state:
					getPlaylistSortId(option) === getPlaylistSortId(sort) ? 'on' : 'off',
				onPress: () => setSort(option),
			})),
		})

		if (isLocal && !isSharedSubscriber) {
			menu.add({
				title: '手动调整顺序',
				image: REORDER_ICON,
				onPress: () => {
					// 拖拽调整的是自定义顺序，需要先切回去才能看到真实位置
					if (isSorted) {
						setSort(DEFAULT_PLAYLIST_SORT)
						toast.info('已切换回自定义顺序')
					}

					store.enterSelection()
				},
			})
		}

		if (!isSharedSubscriber) {
			menu.add({
				title: '编辑播放列表信息',
				image: EDIT_ICON,
				onPress: () => {
					openModal('EditPlaylistMetadata', { playlist: playlistMetadata })
				},
			})

			if (playlistMetadata.type === 'dynamic') {
				menu.add({
					title: '添加源歌单',
					image: ADD_ICON,
					onPress: () => {
						openModal('MergePlaylists', { playlistId: playlistMetadata.id })
					},
				})
			}
		}

		if (
			isLocal &&
			playlistMetadata.validTrackCount !== undefined &&
			playlistMetadata.validTrackCount < playlistMetadata.itemCount &&
			!isSharedSubscriber
		) {
			menu.add({
				title: '清除失效视频',
				image: DELETE_ICON,
				attributes: { destructive: true },
				onPress: () => {
					alert(
						'清除失效视频',
						'确定从播放列表移除所有失效视频？',
						[
							{ text: '取消' },
							{ text: '确定', onPress: () => void clearInvalidVideos() },
						],
						{ cancelable: true },
					)
				},
			})
		}

		if (
			isLocal &&
			playlistMetadata.remoteSyncId === null &&
			!isSharedSubscriber
		) {
			menu.add({
				title: '同步到 B 站',
				image: SYNC_ICON,
				onPress: () => {
					openModal(
						'SyncLocalToBilibili',
						{ playlistId: playlistMetadata.id },
						{ dismissible: false },
					)
				},
			})
		}

		if (isLocal && !playlistMetadata.shareId) {
			menu.add({
				title: '设为共享歌单',
				image: SHARE_ICON,
				onPress: () => {
					openModal('EnableSharing', { playlistId: playlistMetadata.id })
				},
			})
		}

		const shareId = playlistMetadata.shareId

		if (shareId) {
			menu.add({
				title: '共享设置',
				image: LINK_ICON,
				onPress: () => {
					openModal('EnableSharing', {
						playlistId: playlistMetadata.id,
						shareId,
						shareRole: playlistMetadata.shareRole,
					})
				},
			})
		}

		menu.add({
			title: playlistMetadata.isPinned ? '取消置顶' : '置顶',
			image: playlistMetadata.isPinned ? UNPIN_ICON : PIN_ICON,
			onPress: () => {
				editPlaylistMetadata({
					playlistId: playlistMetadata.id,
					payload: {
						isPinned: !playlistMetadata.isPinned,
					},
				})
			},
		})

		menu.add({
			title: '删除播放列表',
			image: DELETE_ICON,
			attributes: { destructive: true },
			onPress: () => {
				alert(
					'删除播放列表',
					deletePlaylistDialogPrompt(playlistMetadata, colors),
					[{ text: '取消' }, { text: '确定', onPress: onClickDeletePlaylist }],
					{ cancelable: true },
				)
			},
		})
	}

	const playlistHeader = (
		<PlaylistHeader
			coverRef={coverRef}
			collapse={collapse}
			playlist={playlistMetadata}
			onClickPlayAll={playAll}
			resumeCard={resumeCard}
			onClickResume={handleResume}
			onClickSync={handleSync}
			onClickCopyToLocalPlaylist={() =>
				openModal('DuplicateLocalPlaylist', {
					sourcePlaylistId: Number(id),
					rawName: playlistMetadata.title,
				})
			}
			onPressAuthor={(author) =>
				author.remoteId &&
				router.navigate({
					pathname: '/playlist/remote/uploader/[mid]',
					params: { mid: author.remoteId },
				})
			}
			shareMembers={shareMembers}
			onPressShareMember={handlePressShareMember}
			primaryButtonColor={primaryButtonColor}
			primaryButtonTextColor={primaryButtonTextColor}
			secondaryButtonContainerColor={secondaryButtonContainerColor}
			secondaryButtonIconColor={secondaryButtonIconColor}
		/>
	)

	return (
		<View
			pointerEvents={loading ? 'none' : 'auto'}
			style={[styles.container, { backgroundColor }]}
		>
			<PlaylistPlayerPreferenceDialog
				playlist={playlistMetadata}
				visible={playerPreferenceVisible}
				onDismiss={() => setPlayerPreferenceVisible(false)}
			/>
			<Appbar.Header
				elevated
				style={{ backgroundColor: 'transparent' }}
			>
				<Appbar.BackAction onPress={() => router.back()} />
				{selectMode ? (
					<PlaylistSelectionBar
						store={store}
						playlistId={Number(id)}
						onTitlePress={handleDoubleTap}
						onRemove={
							playlistMetadata.type === 'local'
								? (trackIds) =>
										deleteTrackFromLocalPlaylist({
											playlistId: Number(id),
											trackIds,
										})
								: undefined
						}
					/>
				) : (
					<>
						<Pressable
							accessibilityLabel={
								isTwoPane ? '双击回到顶部' : playlistMetadata.title
							}
							onLayout={isTwoPane ? undefined : collapse.measureBar}
							style={{ flex: 1, height: appBarHeight }}
							onPress={handleDoubleTap}
						/>
						{playlistMetadata.shareId && hasSyncFailures && (
							<Appbar.Action
								testID='local-playlist-sync-failures'
								icon='alert-circle'
								color={colors.error}
								onPress={presentSyncFailuresSheet}
								accessibilityLabel='同步失败'
							/>
						)}
						{isPullingShared && (
							<Appbar.Action
								icon={pullingIcon}
								disabled
							/>
						)}
						<Appbar.Action
							testID='local-playlist-search'
							icon={startSearch ? 'close' : 'magnify'}
							onPress={() => state$.searching.toggle()}
						/>
						<MenuView {...menuActions}>
							<Appbar.Action
								icon='dots-vertical'
								testID='local-playlist-menu'
								accessibilityLabel='播放列表操作'
							/>
						</MenuView>
					</>
				)}
			</Appbar.Header>

			<PlaylistSearchBar
				store={store}
				height={collapse.searchHeight}
			/>
			{!isTwoPane && (
				<View
					style={{ zIndex: 5 }}
					pointerEvents='box-none'
				>
					<CollapsingPlaylistHeader
						playlist={playlistMetadata}
						coverRef={coverRef}
						collapse={collapse}
						selecting={selectMode}
					/>
				</View>
			)}

			<PlaylistDetailLayout header={playlistHeader}>
				{(listHeader) => (
					<View
						ref={listContainerRef}
						style={{ flex: 1 }}
						onLayout={onListLayout}
					>
						<LocalTrackList
							listRef={listRef}
							isStale={isStale}
							tracks={finalPlaylistData}
							ListEmptyComponent={
								loading ? (
									<TrackListItemSkeletonGroup
										count={3}
										animate
									/>
								) : null
							}
							playlist={playlistMetadata}
							handleTrackPress={handleTrackPress}
							trackMenuItems={trackMenuItems}
							store={store}
							isOffline={isOffline}
							isSearching={startSearch}
							playableOfflineKeys={playableOfflineKeys}
							downloadStatus={downloadStatus}
							onEndReached={
								contents?.hasNextPage &&
								!startSearch &&
								!contents.isFetchingNextPage
									? () => contents.fetchNextPage()
									: undefined
							}
							onDragStart={canDragReorder ? handleDragStart : undefined}
							onDragUpdate={canDragReorder ? handleDragUpdate : undefined}
							onDragEnd={canDragReorder ? handleDragEnd : undefined}
							onViewableItemsChanged={store.onViewableItemsChanged}
							viewabilityConfig={viewabilityConfig}
							onScroll={onScroll}
							sharedValues={{ scrollOffset: collapse.scrollOffset }}
							{...collapse.listProps}
							ListHeaderComponent={
								<>
									{listHeader}
									{isSharedLoggedOut && (
										<View
											style={[
												styles.syncPausedNotice,
												{ backgroundColor: colors.surfaceVariant },
											]}
										>
											<Text
												variant='bodyMedium'
												style={{ color: colors.onSurfaceVariant }}
											>
												登录 BBPlayer
												账号后才能使用共享同步功能。当前修改会保存在本地，并在下次登录后继续同步。
											</Text>
										</View>
									)}
								</>
							}
						/>
						{contents && (
							<LocateCurrentTrackButton
								store={store}
								playlistId={Number(id)}
								listRef={listRef}
								tracks={finalPlaylistData}
								pageCount={contents.data.pages.length}
								hasNextPage={contents.hasNextPage}
								isFetchingNextPage={contents.isFetchingNextPage}
								fetchNextPage={contents.fetchNextPage}
							/>
						)}

						{dragging !== null && draggedTrack && (
							<Animated.View
								pointerEvents='none'
								style={[styles.ghostContainer, ghostAnimatedStyle]}
							>
								<View style={styles.ghostInner}>
									<TrackListItem
										index={dragging.trackIndex}
										data={draggedTrack}
										playlist={playlistMetadata}
										selectMode={true}
										isSelected={false}
										toggleSelected={() => void 0}
										enterSelectMode={() => void 0}
										onTrackPress={() => void 0}
										onMenuPress={() => void 0}
										onDragStart={() => void 0}
									/>
								</View>
							</Animated.View>
						)}
					</View>
				)}
			</PlaylistDetailLayout>

			{membersSheetMounted && (
				<SharedPlaylistMembersSheet
					ref={setMembersSheetRef}
					shareId={playlistMetadata.shareId}
				/>
			)}
			{syncFailuresSheetMounted && (
				<SyncFailuresSheet
					ref={setSyncFailuresSheetRef}
					playlistId={playlistMetadata.id}
				/>
			)}
		</View>
	)
}

const styles = StyleSheet.create({
	container: { flex: 1 },
	searchbarContainer: { overflow: 'hidden' },
	ghostContainer: {
		position: 'absolute',
		left: 0,
		right: 0,
	},
	ghostInner: {
		opacity: 0.85,
		elevation: 8,
		shadowColor: '#000',
		shadowOffset: { width: 0, height: 4 },
		shadowOpacity: 0.3,
		shadowRadius: 6,
	},
	syncPausedNotice: {
		marginHorizontal: 16,
		marginBottom: 12,
		borderRadius: 8,
		paddingHorizontal: 12,
		paddingVertical: 10,
	},
})
