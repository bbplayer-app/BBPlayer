import { Icon } from '@expo/ui'
import { LegendList, type LegendListRef } from '@legendapp/list/react-native'
import { useNavigation } from 'expo-router'
import type { NativeStackNavigationProp } from 'expo-router/native-stack'
import type { ParamListBase } from 'expo-router/react-navigation'
import {
	memo,
	useCallback,
	useEffect,
	useRef,
	useDeferredValue,
	useMemo,
	useState,
} from 'react'
import { Platform, RefreshControl, StyleSheet, View } from 'react-native'
import { Searchbar, Text, useTheme } from 'react-native-paper'

import { MenuView } from '@/components/common/FunctionalMenu'
import IconButton from '@/components/common/IconButton'
import { DataFetchingError } from '@/features/library/shared/DataFetchingError'
import { useLibraryGrid } from '@/features/library/shared/useLibraryGrid'
import { LocalPlaylistListSkeleton } from '@/features/library/skeletons/LibraryTabSkeleton'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import {
	usePlaylistLists,
	useSearchPlaylists,
} from '@/hooks/queries/db/playlist'
import useAppStore from '@/hooks/stores/useAppStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { useMenuActions } from '@/hooks/ui/useMenuActions'
import { selectBatchSyncTargets } from '@/lib/facades/syncBilibiliPlaylist/batch'
import {
	NOW_PLAYING_BAR_HEIGHT,
	NOW_PLAYING_BAR_MARGIN,
} from '@/theme/dimensions'
import type { Playlist } from '@/types/core/media'
import toast from '@/utils/toast'

import LocalPlaylistItem from './LocalPlaylistItem'

const CREATE_PLAYLIST_ICON = Icon.select({
	ios: 'plus.rectangle.on.rectangle',
	android: import('@expo/material-symbols/playlist_add.xml'),
})

const IMPORT_PLAYLIST_ICON = Icon.select({
	ios: 'link',
	android: import('@expo/material-symbols/link.xml'),
})

const SUBSCRIBE_PLAYLIST_ICON = Icon.select({
	ios: 'person.2',
	android: import('@expo/material-symbols/group.xml'),
})

const MERGE_PLAYLIST_ICON = Icon.select({
	ios: 'arrow.merge',
	android: import('@expo/material-symbols/merge.xml'),
})

const SYNC_ALL_ICON = Icon.select({
	ios: 'arrow.triangle.2.circlepath',
	android: import('@expo/material-symbols/sync.xml'),
})

const LocalPlaylistListComponent = memo(() => {
	const { colors } = useTheme()
	const { columns } = useLibraryGrid()
	const haveTrack = useHasCurrentTrack()
	const [refreshing, setRefreshing] = useState(false)
	const [searchQuery, setSearchQuery] = useState('')
	const deferredSearchQuery = useDeferredValue(searchQuery)
	const openModal = useModalStore((state) => state.open)
	const hasBilibiliCookie = useAppStore((state) => state.hasBilibiliCookie)

	const listRef = useRef<LegendListRef>(null)
	const openedPlaylist = useRef<number | null>(null)
	const stack = useNavigation<NativeStackNavigationProp<ParamListBase>>('/')
	const barStyle = useAppStore((state) => state.settings.nowPlayingBarStyle)

	const rememberPlaylist = useCallback((id: number) => {
		openedPlaylist.current = id
	}, [])

	const renderPlaylistItem = useCallback(
		({ item }: { item: Playlist & { isToView?: boolean } }) => (
			<LocalPlaylistItem
				item={item}
				onOpen={rememberPlaylist}
			/>
		),
		[rememberPlaylist],
	)

	// 共享元素在根图层上移动。离开音乐库后，仅将被播放条挡住的行移到可见区域。
	useEffect(() => {
		return stack.addListener('transitionEnd', ({ data }) => {
			if (!data.closing) return

			const id = openedPlaylist.current

			openedPlaylist.current = null

			const list = listRef.current

			if (!haveTrack || !list || id === null) return

			const state = list.getState()
			const index = state.indexByKey(String(id))

			if (index === undefined) return

			const rowBottom = state.positionAtIndex(index) + state.sizeAtIndex(index)
			const docked = barStyle === 'bottom' && Platform.OS !== 'ios'

			const clearance =
				NOW_PLAYING_BAR_HEIGHT[barStyle] + (docked ? 0 : NOW_PLAYING_BAR_MARGIN)

			const offset = rowBottom - state.scrollLength + clearance

			if (offset > state.scroll)
				void list.scrollToOffset({ offset, animated: false })
		})
	}, [stack, haveTrack, barStyle])

	const {
		data: playlists,
		isPending: playlistsIsPending,
		isRefetching: playlistsIsRefetching,
		refetch,
		isError: playlistsIsError,
	} = usePlaylistLists()

	const { data: searchResults } = useSearchPlaylists(deferredSearchQuery, true)

	const finalPlaylists = useMemo(() => {
		if (deferredSearchQuery.trim()) {
			return searchResults ?? []
		}

		if (!playlists) return []

		if (!hasBilibiliCookie()) return playlists

		return [
			{
				id: 1145141919810,
				title: '稍后再看',
				author: null,
				description: null,
				coverUrl: null,
				itemCount: 0,
				type: 'favorite',
				remoteSyncId: null,
				lastSyncedAt: null,
				createdAt: new Date(),
				updatedAt: new Date(),
				isToView: true,
			},
			...playlists,
		] as (Playlist & { isToView?: boolean })[]
	}, [hasBilibiliCookie, playlists, deferredSearchQuery, searchResults])

	const keyExtractor = useCallback((item: Playlist) => item.id.toString(), [])

	const onRefresh = async () => {
		setRefreshing(true)
		await refetch()
		setRefreshing(false)
	}

	const handleSyncAll = () => {
		const targets = selectBatchSyncTargets(playlists ?? [])

		if (targets.length === 0) {
			toast.info('还没有从 Bilibili 同步来的歌单')

			return
		}

		openModal('SyncAllFromBilibili', { targets }, { dismissible: false })
	}

	const menuActions = useMenuActions([
		{
			title: '新建播放列表',
			image: CREATE_PLAYLIST_ICON,
			onPress: () =>
				openModal('CreatePlaylist', { redirectToNewPlaylist: true }),
		},
		{
			title: '导入外部歌单',
			image: IMPORT_PLAYLIST_ICON,
			onPress: () => openModal('InputExternalPlaylistInfo', undefined),
		},
		{
			title: '订阅共享歌单',
			image: SUBSCRIBE_PLAYLIST_ICON,
			onPress: () => openModal('SubscribeToSharedPlaylist', undefined),
		},
		{
			title: '动态合并歌单',
			image: MERGE_PLAYLIST_ICON,
			onPress: () => openModal('MergePlaylists', {}),
		},
		{
			title: '同步全部歌单',
			image: SYNC_ALL_ICON,
			onPress: handleSyncAll,
		},
	])

	if (playlistsIsPending) {
		return <LocalPlaylistListSkeleton />
	}

	if (playlistsIsError) {
		return (
			<DataFetchingError
				text='加载失败'
				onRetry={() => onRefresh()}
			/>
		)
	}

	return (
		<View style={styles.container}>
			<View style={styles.headerContainer}>
				<Text
					variant='titleMedium'
					style={styles.headerTitle}
				>
					播放列表
				</Text>
				<View style={styles.headerActionsContainer}>
					<Text variant='bodyMedium'>
						{playlists.length ?? 0}&thinsp;个播放列表
					</Text>
					<MenuView {...menuActions}>
						<IconButton
							icon='plus'
							testID='library-playlist-menu'
							accessibilityLabel='播放列表操作'
							size={20}
						/>
					</MenuView>
				</View>
			</View>
			<Searchbar
				placeholder='搜索播放列表'
				testID='library-playlist-search'
				onChangeText={setSearchQuery}
				value={searchQuery}
				mode='bar'
				style={styles.searchbar}
				inputStyle={styles.searchInput}
			/>
			<View
				style={{
					flex: 1,
					opacity: searchQuery !== deferredSearchQuery ? 0.5 : 1,
				}}
			>
				<LegendList
					ref={listRef}
					numColumns={columns}
					contentContainerStyle={{ paddingBottom: haveTrack ? 90 : 10 }}
					showsVerticalScrollIndicator={false}
					data={finalPlaylists ?? []}
					renderItem={renderPlaylistItem}
					recycleItems
					refreshControl={
						<RefreshControl
							refreshing={refreshing || playlistsIsRefetching}
							onRefresh={onRefresh}
							colors={[colors.primary]}
							progressViewOffset={50}
						/>
					}
					keyExtractor={keyExtractor}
					ListEmptyComponent={
						<Text
							testID='library-playlist-empty'
							style={styles.emptyList}
						>
							没有播放列表
						</Text>
					}
				/>
			</View>
		</View>
	)
})

const styles = StyleSheet.create({
	container: {
		flex: 1,
		marginHorizontal: 16,
	},
	headerContainer: {
		minHeight: 48,
		marginBottom: 4,
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		flexWrap: 'wrap',
		columnGap: 8,
	},
	headerTitle: {
		fontWeight: 'bold',
	},
	headerActionsContainer: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	searchInput: {
		alignSelf: 'center',
	},
	searchbar: {
		borderRadius: 9999,
		textAlign: 'center',
		height: 45,
		marginBottom: 20,
		marginTop: 0,
	},

	emptyList: {
		textAlign: 'center',
	},
})

LocalPlaylistListComponent.displayName = 'LocalPlaylistListComponent'

export default LocalPlaylistListComponent
