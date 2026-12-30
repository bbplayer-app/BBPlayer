import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Dialog, RadioButton, Text, useTheme } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import Button from '@/components/common/Button'
import { useBatchAddTracksToLocalPlaylist } from '@/hooks/mutations/db/playlist'
import { usePlaylistLists } from '@/hooks/queries/db/playlist'
import { useModalStore } from '@/hooks/stores/useModalStore'
import type { Playlist } from '@/types/core/media'
import type { ListRenderItemInfoWithExtraData } from '@/types/legendlist'
import type { ModalPropsMap } from '@/types/navigation'

const renderPlaylistItem = ({
	item,
	extraData,
}: ListRenderItemInfoWithExtraData<
	Playlist,
	{ selectedPlaylistId: number; setSelectedPlaylistId: (id: number) => void }
>) => {
	if (!extraData) throw new Error('Extradata 不存在')
	const isChecked = extraData.selectedPlaylistId === item.id
	const isDisabled = item.type !== 'local'
	const setSelectedPlaylistId = extraData.setSelectedPlaylistId

	return (
		<RadioButton.Item
			label={item.title}
			value={String(item.id)}
			status={isChecked ? 'checked' : 'unchecked'}
			onPress={() => !isDisabled && setSelectedPlaylistId(item.id)}
			disabled={isDisabled}
		/>
	)
}

const BatchAddTracksToLocalPlaylistModal = memo(
	function AddTracksToLocalPlaylistModal(
		props: ModalPropsMap['BatchAddTracksToLocalPlaylist'],
	) {
		const payloads = 'payloads' in props ? props.payloads : undefined

		const { shareable, localKind } = useMemo(() => {
			let files = 0
			let clips = 0

			const eligible = payloads?.filter(({ track }) => {
				if (track.playbackRange?.segmentId) clips++
				else if (track.source === 'local') files++
				else return true

				return false
			})

			const kind = files
				? clips
					? '本地文件或虚拟曲目'
					: '本地文件'
				: '虚拟曲目'

			return { shareable: eligible, localKind: kind }
		}, [payloads])

		const localOnly = 'onSelect' in props || shareable?.length === 0

		const { colors } = useTheme()
		const modalClose = useModalStore((state) => state.close)

		const close = useCallback(
			() => modalClose('BatchAddTracksToLocalPlaylist'),
			[modalClose],
		)

		const openModal = useModalStore((state) => state.open)

		const {
			data: allPlaylists,
			isPending: isPlaylistsPending,
			isError: isPlaylistsError,
			refetch: refetchPlaylists,
		} = usePlaylistLists()

		const filteredPlaylists = useMemo(
			() =>
				allPlaylists?.filter(
					(p) =>
						p.type === 'local' &&
						p.shareRole !== 'subscriber' &&
						(!localOnly || !p.shareId),
				),
			[allPlaylists, localOnly],
		)

		const { mutate: batchAdd, isPending: isMutating } =
			useBatchAddTracksToLocalPlaylist()

		const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(
			null,
		)

		const selectedPlaylist = filteredPlaylists?.find(
			(p) => p.id === selectedPlaylistId,
		)

		const skippedCount =
			selectedPlaylist?.shareId && payloads && shareable
				? payloads.length - shareable.length
				: 0

		let hint = '与远程同步或订阅的共享歌单不会显示'

		if (localOnly) hint = localKind + '仅可添加到未共享的本地歌单'

		if (skippedCount)
			hint = `此歌单已共享，将跳过 ${skippedCount} 首${localKind}。`

		const isLoading = isPlaylistsPending
		const isError = isPlaylistsError

		const handleDismiss = useCallback(() => {
			if (isMutating) return
			close()
		}, [close, isMutating])

		const handleRetry = useCallback(() => {
			if (isPlaylistsError) void refetchPlaylists()
		}, [isPlaylistsError, refetchPlaylists])

		const handleConfirm = useCallback(() => {
			if (isMutating || !selectedPlaylist) return

			if ('onSelect' in props) {
				useModalStore
					.getState()
					.doAfterModalHostClosed(() => props.onSelect(selectedPlaylist.id))
				close()

				return
			}

			batchAdd(
				{
					playlistId: selectedPlaylist.id,
					payloads:
						selectedPlaylist.shareId && shareable ? shareable : props.payloads,
				},
				{
					onSettled: () => close(),
				},
			)
		}, [batchAdd, close, isMutating, props, selectedPlaylist, shareable])

		const keyExtractor = useCallback((item: Playlist) => item.id.toString(), [])

		const extraData = useMemo(
			() => ({
				selectedPlaylistId,
				setSelectedPlaylistId,
			}),
			[selectedPlaylistId, setSelectedPlaylistId],
		)

		const renderContent = () => {
			if (isLoading) {
				return (
					<Dialog.Content style={styles.loadingContainer}>
						<ActivityIndicator size={'large'} />
					</Dialog.Content>
				)
			}

			if (isError) {
				return (
					<>
						<Dialog.Content>
							<Text style={[styles.errorText, { color: colors.error }]}>
								加载歌单列表失败
							</Text>
						</Dialog.Content>
						<Dialog.Actions>
							<Button onPress={handleDismiss}>关闭</Button>
							<Button
								testID='batch-add-retry'
								onPress={handleRetry}
							>
								重试
							</Button>
						</Dialog.Actions>
					</>
				)
			}

			return (
				<>
					<Dialog.ScrollArea style={styles.listContainer}>
						<LegendList
							data={filteredPlaylists ?? []}
							renderItem={renderPlaylistItem}
							keyExtractor={keyExtractor}
							extraData={extraData}
							recycleItems
							showsVerticalScrollIndicator={false}
							ListEmptyComponent={
								<View style={styles.emptyListContainer}>
									<Text>暂无可添加的歌单</Text>
								</View>
							}
						/>
					</Dialog.ScrollArea>
					<Dialog.Content>
						<Text variant='bodySmall'>{hint}</Text>
					</Dialog.Content>
					<Dialog.Actions style={styles.actionsContainer}>
						<Button
							testID='batch-add-create-playlist'
							onPress={() =>
								openModal('CreatePlaylist', {
									redirectToNewPlaylist: false,
									onCreated: setSelectedPlaylistId,
								})
							}
						>
							创建歌单
						</Button>
						<View style={styles.rightActionsContainer}>
							<Button
								onPress={handleDismiss}
								disabled={isMutating}
							>
								取消
							</Button>
							<Button
								testID='batch-add-confirm'
								onPress={handleConfirm}
								loading={isMutating}
								disabled={isMutating || !selectedPlaylist}
							>
								{skippedCount ? '跳过并添加' : '确认'}
							</Button>
						</View>
					</Dialog.Actions>
				</>
			)
		}

		return (
			<>
				<Dialog.Title>添加到歌单</Dialog.Title>
				{renderContent()}
			</>
		)
	},
)

const styles = StyleSheet.create({
	loadingContainer: {
		alignItems: 'center',
		paddingVertical: 20,
	},
	errorText: {
		textAlign: 'center',
	},
	listContainer: {
		height: 300,
	},
	emptyListContainer: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
	},
	actionsContainer: {
		justifyContent: 'space-between',
	},
	rightActionsContainer: {
		flexDirection: 'row',
		alignItems: 'center',
	},
})

BatchAddTracksToLocalPlaylistModal.displayName = 'AddTracksToLocalPlaylistModal'

export default BatchAddTracksToLocalPlaylistModal
