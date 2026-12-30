import { DownloadState } from '@bbplayer/orpheus'
import { Icon } from '@expo/ui'
import * as Clipboard from 'expo-clipboard'
import { useRouter } from 'expo-router'
import { useCallback } from 'react'

import { alert } from '@/components/modals/AlertModal'
import type { TrackMenuItem } from '@/features/playlist/local/components/LocalPlaylistItem'
import { segmentMenuItem } from '@/features/segments/navigation'
import { useRemoveDownloadsMutation } from '@/hooks/mutations/orpheus'
import { downloadFullTrack } from '@/lib/player/downloads'
import type { Playlist, Track } from '@/types/core/media'
import { downloadKey } from '@/utils/downloadKey'
import { toastAndLogError } from '@/utils/error-handling'
import { addToQueue } from '@/utils/player'
import toast from '@/utils/toast'

const PLAY_NEXT_ICON = Icon.select({
	ios: 'arrow.right.to.line.circle',
	android: import('@expo/material-symbols/skip_next.xml'),
})

const ADD_TO_PLAYLIST_ICON = Icon.select({
	ios: 'plus.rectangle.on.rectangle',
	android: import('@expo/material-symbols/playlist_add.xml'),
})

const INFO_ICON = Icon.select({
	ios: 'doc.text',
	android: import('@expo/material-symbols/description.xml'),
})

const ARTIST_ICON = Icon.select({
	ios: 'person.crop.circle',
	android: import('@expo/material-symbols/person.xml'),
})

const DOWNLOAD_ICON = Icon.select({
	ios: 'arrow.down.circle',
	android: import('@expo/material-symbols/download.xml'),
})

const REMOVE_CACHE_ICON = Icon.select({
	ios: 'trash',
	android: import('@expo/material-symbols/delete_sweep.xml'),
})

const LINK_ICON = Icon.select({
	ios: 'link',
	android: import('@expo/material-symbols/link.xml'),
})

const EDIT_ICON = Icon.select({
	ios: 'pencil',
	android: import('@expo/material-symbols/edit.xml'),
})

const DELETE_ICON = Icon.select({
	ios: 'trash',
	android: import('@expo/material-symbols/delete.xml'),
})

const SCOPE = 'UI.Playlist.Local.Menu'

interface LocalPlaylistMenuProps {
	deleteTrack: (trackId: number) => void
	openAddToPlaylistModal: (track: Track) => void
	openEditTrackModal: (track: Track) => void
	playlist: Playlist | null | undefined
	isReadOnly: boolean
}

export function useLocalPlaylistMenu({
	deleteTrack,
	openAddToPlaylistModal,
	openEditTrackModal,
	playlist,
	isReadOnly,
}: LocalPlaylistMenuProps) {
	const router = useRouter()
	const { mutate: removeDownloads } = useRemoveDownloadsMutation()
	const playlistId = playlist?.id

	const playNext = useCallback(
		async (track: Track) => {
			if (playlistId === undefined) return

			const added = await addToQueue({
				tracks: [track],
				playlistId,
				playNow: false,
				clearQueue: false,
				playNext: true,
			})

			if (added) toast.success('添加到下一首播放成功')
		},
		[playlistId],
	)

	const menuFunctions = (
		item: Track,
		downloadState?: DownloadState,
	): TrackMenuItem[] => {
		if (!playlist) return []

		const menuItems: TrackMenuItem[] = [
			{
				title: '下一首播放',
				testID: 'track-menu-play-next',
				leadingIcon: PLAY_NEXT_ICON,
				onPress: () => playNext(item),
				isHighFreq: true,
			},
			{
				title: '添加到本地歌单',
				testID: 'track-menu-add-to-playlist',
				leadingIcon: ADD_TO_PLAYLIST_ICON,
				onPress: () => openAddToPlaylistModal(item),
				isHighFreq: true,
			},
		]

		if (item.source === 'bilibili') {
			menuItems.push(
				{
					title: '查看详细信息',
					testID: 'track-menu-view-details',
					leadingIcon: INFO_ICON,
					onPress: () =>
						router.navigate({
							pathname: '/playlist/remote/multipage/[bvid]',
							params: { bvid: item.bilibiliMetadata.bvid },
						}),
				},
				{
					title: '查看 up 主作品',
					testID: 'track-menu-view-uploader',
					leadingIcon: ARTIST_ICON,
					onPress: () => {
						if (!item.artist?.remoteId) {
							return
						}

						router.navigate({
							pathname: '/playlist/remote/uploader/[mid]',
							params: { mid: item.artist?.remoteId },
						})
					},
				},
				{
					title:
						downloadState === DownloadState.COMPLETED
							? '删除缓存'
							: item.playbackRange
								? '缓存整首'
								: '缓存音频',
					testID: 'track-menu-download',
					leadingIcon:
						downloadState === DownloadState.COMPLETED
							? REMOVE_CACHE_ICON
							: DOWNLOAD_ICON,
					onPress: async () => {
						if (downloadState === DownloadState.COMPLETED) {
							alert(
								'删除整首缓存？',
								'原曲和所有片段共用这份下载。删除后，它们都将失去这份离线缓存。',
								[
									{ text: '取消' },
									{
										text: '删除',
										onPress: () =>
											removeDownloads([downloadKey(item)], {
												onSuccess: () => toast.success('删除缓存成功'),
												onError: (error) =>
													toastAndLogError('删除缓存失败', error, SCOPE),
											}),
									},
								],
								{ cancelable: true },
							)

							return
						}

						try {
							await downloadFullTrack(item)
							toast.success(
								item.playbackRange ? '已开始下载整首原曲' : '已开始下载',
							)
						} catch (error) {
							toastAndLogError('缓存音频失败', error, SCOPE)
						}
					},
					isHighFreq: true,
				},
			)
		}

		menuItems.push(
			{
				title: '复制封面链接',
				testID: 'track-menu-copy-cover',
				leadingIcon: LINK_ICON,
				onPress: () => {
					void Clipboard.setStringAsync(item.coverUrl ?? '')
					toast.success('已复制到剪贴板')
				},
			},
			segmentMenuItem(item),
			{
				title: '编辑信息',
				testID: 'track-menu-edit-metadata',
				leadingIcon: EDIT_ICON,
				onPress: () => openEditTrackModal(item),
			},
		)

		if (playlist?.type === 'local' && !isReadOnly) {
			menuItems.push({
				title: '删除歌曲',
				testID: 'track-menu-delete',
				leadingIcon: DELETE_ICON,
				onPress: () =>
					alert(
						'确定？',
						'确定从列表中移除该歌曲？',
						[
							{
								text: '取消',
							},
							{
								text: '确定',
								onPress: () => deleteTrack(item.id),
							},
						],
						{
							cancelable: true,
						},
					),
				danger: true,
			})
		}

		return menuItems
	}

	return menuFunctions
}
