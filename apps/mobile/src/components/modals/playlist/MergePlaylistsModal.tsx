import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Dialog, Text, TextInput, TouchableRipple } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import Button from '@/components/common/Button'
import UniversalCheckbox from '@/components/common/UniversalCheckbox'
import {
	useAddDynamicPlaylistSources,
	useMergePlaylists,
} from '@/hooks/mutations/db/playlist'
import {
	useDynamicPlaylistSourceIds,
	usePlaylistLists,
} from '@/hooks/queries/db/playlist'
import { useModalStore } from '@/hooks/stores/useModalStore'
import type { Playlist } from '@/types/core/media'
import type { ListRenderItemInfoWithExtraData } from '@/types/legendlist'

const SelectablePlaylistItem = memo(function SelectablePlaylistItem({
	item,
	isSelected,
	onToggle,
}: {
	item: Playlist
	isSelected: boolean
	onToggle: (id: number) => void
}) {
	return (
		<TouchableRipple onPress={() => onToggle(item.id)}>
			<View style={styles.itemContainer}>
				<View style={{ flex: 1 }}>
					<Text
						variant='bodyLarge'
						numberOfLines={1}
					>
						{item.title}
					</Text>
					<Text
						variant='bodySmall'
						style={{ opacity: 0.7 }}
					>
						{item.itemCount} 首歌曲
					</Text>
				</View>
				<UniversalCheckbox
					status={isSelected ? 'checked' : 'unchecked'}
					onPress={() => onToggle(item.id)}
				/>
			</View>
		</TouchableRipple>
	)
})

type RenderExtraData = {
	selectedIds: Set<number>
	onToggle: (id: number) => void
}

const renderPlaylistItem = ({
	item,
	extraData,
}: ListRenderItemInfoWithExtraData<Playlist, RenderExtraData>) => {
	if (!extraData) return null

	return (
		<SelectablePlaylistItem
			item={item}
			isSelected={extraData.selectedIds.has(item.id)}
			onToggle={extraData.onToggle}
		/>
	)
}

export default function MergePlaylistsModal({
	playlistId,
}: {
	playlistId?: number
}) {
	const close = useModalStore((state) => state.close)
	const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
	const [newTitle, setNewTitle] = useState('')
	const isEditMode = playlistId !== undefined
	const minimumSelection = isEditMode ? 1 : 2

	const { data: playlists, isPending, isError } = usePlaylistLists()

	const {
		data: existingSourceIds,
		isPending: isSourcesPending,
		isError: isSourcesError,
	} = useDynamicPlaylistSourceIds(playlistId)

	const { mutateAsync: mergePlaylists, isPending: isMerging } =
		useMergePlaylists()

	const { mutateAsync: addSources, isPending: isAdding } =
		useAddDynamicPlaylistSources()

	const isSubmitting = isMerging || isAdding
	const isLoading = isPending || (isEditMode && isSourcesPending)
	const hasError = isError || (isEditMode && isSourcesError)

	const existingSourceIdSet = useMemo(
		() => new Set(existingSourceIds ?? []),
		[existingSourceIds],
	)

	const availablePlaylists = useMemo(
		() =>
			playlists?.filter(
				(playlist) =>
					playlist.type !== 'dynamic' &&
					playlist.id !== playlistId &&
					!existingSourceIdSet.has(playlist.id),
			) ?? [],
		[playlists, playlistId, existingSourceIdSet],
	)

	const toggleSelection = useCallback((id: number) => {
		setSelectedIds((prev) => {
			const next = new Set(prev)

			if (next.has(id)) {
				next.delete(id)
			} else {
				next.add(id)
			}

			return next
		})
	}, [])

	const handleConfirm = async () => {
		if (selectedIds.size < minimumSelection) return

		if (!isEditMode && !newTitle.trim()) return

		try {
			if (playlistId !== undefined) {
				await addSources({
					playlistId,
					sourcePlaylistIds: Array.from(selectedIds),
				})
			} else {
				await mergePlaylists({
					sourcePlaylistIds: Array.from(selectedIds),
					title: newTitle.trim(),
				})
			}

			close('MergePlaylists')
		} catch {
			// error handled in mutation
		}
	}

	const extraData = useMemo(
		() => ({ selectedIds, onToggle: toggleSelection }),
		[selectedIds, toggleSelection],
	)

	return (
		<>
			<Dialog.Title>{isEditMode ? '添加源歌单' : '动态合并歌单'}</Dialog.Title>
			<Dialog.Content style={styles.content}>
				{isLoading ? (
					<View style={styles.center}>
						<ActivityIndicator size='large' />
					</View>
				) : hasError ? (
					<View style={styles.center}>
						<Text style={{ opacity: 0.7 }}>加载本地歌单失败</Text>
					</View>
				) : availablePlaylists.length === 0 ? (
					<View style={styles.center}>
						<Text style={{ opacity: 0.7 }}>
							{isEditMode ? '没有可添加的本地歌单' : '没有本地歌单'}
						</Text>
					</View>
				) : (
					<View style={{ flex: 1 }}>
						{!isEditMode && (
							<TextInput
								label='新歌单名称'
								value={newTitle}
								onChangeText={setNewTitle}
								mode='outlined'
								style={styles.input}
							/>
						)}
						<Text
							variant='labelMedium'
							style={styles.subtitle}
						>
							{isEditMode
								? '选择要追加的源歌单，显示时会动态合并并自动去重：'
								: '选择至少两个源歌单（显示时动态合并并自动去重）：'}
						</Text>
						<View style={styles.listContainer}>
							<LegendList
								data={availablePlaylists}
								renderItem={renderPlaylistItem}
								extraData={extraData}
								recycleItems
								keyExtractor={(item) => item.id.toString()}
								showsVerticalScrollIndicator={false}
							/>
						</View>
					</View>
				)}
			</Dialog.Content>
			<Dialog.Actions>
				<Button
					onPress={() => close('MergePlaylists')}
					disabled={isSubmitting}
				>
					取消
				</Button>
				<Button
					testID='merge-playlists-confirm'
					mode='contained'
					onPress={handleConfirm}
					disabled={
						isSubmitting ||
						selectedIds.size < minimumSelection ||
						(!isEditMode && newTitle.trim() === '')
					}
					loading={isSubmitting}
				>
					{isEditMode ? '添加' : '创建'}
				</Button>
			</Dialog.Actions>
		</>
	)
}

const styles = StyleSheet.create({
	content: {
		height: 400,
		paddingHorizontal: 0,
	},
	center: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
	},
	itemContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingHorizontal: 24,
		paddingVertical: 12,
	},
	input: {
		marginHorizontal: 24,
		marginBottom: 16,
	},
	subtitle: {
		marginHorizontal: 24,
		marginBottom: 8,
		opacity: 0.7,
	},
	listContainer: {
		flex: 1,
	},
})
