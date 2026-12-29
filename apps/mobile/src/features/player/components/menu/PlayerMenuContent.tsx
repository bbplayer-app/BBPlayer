import { DownloadState } from '@bbplayer/orpheus'
import { useRouter } from 'expo-router'
import { memo, useCallback, type ReactNode } from 'react'
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native'
import SquircleView from 'react-native-fast-squircle'
import { Icon, List, Text, TouchableRipple, useTheme } from 'react-native-paper'

import { openSegmentEditor } from '@/features/segments/navigation'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import useCurrentTrackSource from '@/hooks/player/useCurrentTrackSource'
import { useBatchDownloadStatus } from '@/hooks/queries/orpheus'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { downloadFullTrack } from '@/lib/player/downloads'
import { switchPlayerMode } from '@/lib/player/playbackSession'
import { downloadKey } from '@/utils/downloadKey'
import { toastAndLogError } from '@/utils/error-handling'
import toast from '@/utils/toast'

export interface PlayerMenuContentProps {
	onAction: (action: () => void) => void
}

export const HighFreqRow = memo(function HighFreqRow({
	children,
	style,
}: {
	children: ReactNode
	style?: StyleProp<ViewStyle>
}) {
	return (
		<View
			style={[
				{
					flexDirection: 'row',
					paddingHorizontal: 12,
					width: '100%',
				},
				style,
			]}
		>
			{children}
		</View>
	)
})

export const HighFreqButton = memo(function HighFreqButton({
	icon,
	label,
	onPress,
	testID,
}: {
	icon: string
	label: string
	onPress: () => void
	testID?: string
}) {
	const { colors } = useTheme()

	return (
		<SquircleView
			style={{
				borderRadius: 20,
				overflow: 'hidden',
				backgroundColor: colors.elevation.level2,
				flex: 1,
				marginHorizontal: 4,
			}}
			cornerSmoothing={0.6}
		>
			<TouchableRipple
				onPress={onPress}
				style={{ flex: 1 }}
				testID={testID}
			>
				<View
					style={{
						alignItems: 'center',
						justifyContent: 'center',
						paddingVertical: 16,
						height: 80,
					}}
				>
					<Icon
						source={icon}
						size={28}
					/>
					<Text
						variant='labelMedium'
						style={{ marginTop: 8 }}
					>
						{label}
					</Text>
				</View>
			</TouchableRipple>
		</SquircleView>
	)
})

export const PlayerDownloadButton = memo(function PlayerDownloadButton({
	onAction,
}: PlayerMenuContentProps) {
	const track = useCurrentTrack()
	const trackId = track ? downloadKey(track) : undefined

	const { data: downloadStatus } = useBatchDownloadStatus(
		trackId ? [trackId] : [],
	)

	const downloadHandler = useCallback(async () => {
		if (!track) return

		try {
			await downloadFullTrack(track)
			toast.success(
				track.playbackRange ? '已将整首原曲加入下载队列' : '已添加到下载队列',
			)
		} catch (e) {
			toastAndLogError(
				'下载音频失败',
				e,
				'Features.Player.PlayerFunctionalMenu',
			)
		}
	}, [track])

	if (!track || track.source === 'local') return null
	const completed = downloadStatus?.[trackId ?? ''] === DownloadState.COMPLETED
	const label = completed ? '重新下载' : '下载'

	return (
		<HighFreqButton
			testID='player-menu-download'
			icon='download'
			label={track.playbackRange ? label + '整首' : label}
			onPress={() => onAction(downloadHandler)}
		/>
	)
})

const AddToBilibiliFavoriteItem = memo(function AddToBilibiliFavoriteItem({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	const source = useCurrentTrackSource()

	if (source !== 'bilibili') return null

	return (
		<List.Item
			testID='player-menu-add-to-bilibili-fav'
			title='添加到 bilibili 收藏夹'
			left={(props) => (
				<List.Icon
					{...props}
					icon='playlist-plus'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (currentTrack?.source !== 'bilibili') return
					useModalStore.getState().open('AddVideoToBilibiliFavorite', {
						bvid: currentTrack.bilibiliMetadata.bvid,
					})
				})
			}
		/>
	)
})

const AddToLocalPlaylistItem = memo(function AddToLocalPlaylistItem({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-add-to-local-playlist'
			title='添加到本地歌单'
			left={(props) => (
				<List.Icon
					{...props}
					icon='playlist-plus'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (!currentTrack) return
					useModalStore.getState().open('UpdateTrackLocalPlaylists', {
						track: currentTrack,
					})
				})
			}
		/>
	)
})

const EditMetadataItem = memo(function EditMetadataItem({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-edit-metadata'
			title='编辑信息'
			left={(props) => (
				<List.Icon
					{...props}
					icon='pencil'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (!currentTrack) return
					useModalStore.getState().open('EditTrackMetadata', {
						track: currentTrack,
					})
				})
			}
		/>
	)
})

const ViewArtistItem = memo(function ViewArtistItem({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	const router = useRouter()

	return (
		<List.Item
			testID='player-menu-view-artist'
			title='查看作者'
			left={(props) => (
				<List.Icon
					{...props}
					icon='account-music'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					const uploaderMid = Number(
						currentTrack?.artist?.remoteId ?? undefined,
					)

					if (!uploaderMid) {
						toast.error('获取视频详细信息失败')
					} else {
						router.navigate({
							pathname: '/playlist/remote/uploader/[mid]',
							params: { mid: String(uploaderMid) },
						})
					}
				})
			}
		/>
	)
})

const ViewVideoItem = memo(function ViewVideoItem({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	const source = useCurrentTrackSource()
	const router = useRouter()

	if (source !== 'bilibili') return null

	return (
		<List.Item
			testID='player-menu-view-video'
			title='查看视频详情'
			left={(props) => (
				<List.Icon
					{...props}
					icon='open-in-new'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					const currentTrack = usePlayerStore.getState().internalTrack

					if (currentTrack?.source !== 'bilibili') return
					router.navigate({
						pathname: '/playlist/remote/multipage/[bvid]',
						params: { bvid: currentTrack.bilibiliMetadata.bvid },
					})
				})
			}
		/>
	)
})

export const SharedTrackActions = memo(function SharedTrackActions({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<>
			<AddToBilibiliFavoriteItem onAction={onAction} />
			<AddToLocalPlaylistItem onAction={onAction} />
			<List.Item
				testID='player-menu-segments'
				title='曲目切分与 AB 循环'
				left={(props) => (
					<List.Icon
						{...props}
						icon='content-cut'
					/>
				)}
				onPress={() =>
					onAction(() => {
						const track = usePlayerStore.getState().internalTrack

						if (track) void openSegmentEditor(track)
					})
				}
			/>
			<EditMetadataItem onAction={onAction} />
			<ViewArtistItem onAction={onAction} />
			<ViewVideoItem onAction={onAction} />
		</>
	)
})

export const ShareSongAction = memo(function ShareSongAction({
	onAction: handleAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-share'
			title='分享歌曲'
			left={(props) => (
				<List.Icon
					{...props}
					icon='share-variant-outline'
				/>
			)}
			onPress={() =>
				handleAction(() => {
					if (!usePlayerStore.getState().internalTrack) return
					useModalStore.getState().open('SongShare', undefined)
				})
			}
		/>
	)
})

/** 播放状态的数据只有 Android 原生会给，iOS 上不显示入口 */
export const PlaybackStatusAction = memo(function PlaybackStatusAction({
	onAction,
}: PlayerMenuContentProps) {
	const router = useRouter()

	if (Platform.OS !== 'android') return null

	return (
		<List.Item
			testID='player-menu-playback-status'
			title='播放状态'
			description='音质、解码和输出链路'
			left={(props) => (
				<List.Icon
					{...props}
					icon='waveform'
				/>
			)}
			onPress={() => onAction(() => router.navigate('/playback-status'))}
		/>
	)
})

export const PlayerModeSwitch = memo(function PlayerModeSwitch({
	onAction,
}: PlayerMenuContentProps) {
	return (
		<List.Item
			testID='player-menu-switch-mode'
			title='切换播放器模式'
			left={(props) => (
				<List.Icon
					{...props}
					icon='swap-horizontal'
				/>
			)}
			onPress={() => {
				const currentMode = playbackContextStore$.context.mode.peek()

				if (!currentMode) return
				const mode = currentMode === 'podcast' ? 'music' : 'podcast'
				const label = mode === 'podcast' ? '播客' : '音乐'
				onAction(() =>
					useModalStore.getState().open('Alert', {
						title: `切换到${label}模式？`,
						message: `仅在本次播放中使用${label}模式，不会更改歌单偏好或默认设置。重新开始播放时，将按歌单偏好或默认设置选择模式。`,
						buttons: [
							{ text: '取消' },
							{
								text: '切换',
								onPress: () => {
									void switchPlayerMode(mode).catch((error: unknown) =>
										toastAndLogError('更新播放设置失败', error, 'Player.Mode'),
									)
								},
							},
						],
					}),
				)
			}}
		/>
	)
})
