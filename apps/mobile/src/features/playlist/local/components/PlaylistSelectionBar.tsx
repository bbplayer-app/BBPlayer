import { useValue } from '@legendapp/state/react'
import { useEffect } from 'react'
import { Appbar } from 'react-native-paper'

import { alert } from '@/components/modals/AlertModal'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { playlistService } from '@/lib/services/playlistService'
import { toastAndLogError } from '@/utils/error-handling'

export function PlaylistSelectionBar({
	store,
	playlistId,
	onRemove,
	onTitlePress,
}: {
	store: PlaylistStore
	playlistId: number
	onRemove?: (ids: number[]) => void
	onTitlePress: React.ComponentProps<typeof Appbar.Content>['onPress']
}) {
	const { state$ } = store
	const count = useValue(() => Object.keys(state$.selected.get()).length)
	const resolving = useValue(state$.resolving)
	const openModal = useModalStore((state) => state.open)

	useEffect(() => store.cancelSelectionRequest, [store])

	async function runAction(action: 'all' | 'invert' | 'add') {
		const query = state$.searching.peek() ? state$.query.peek() : ''

		try {
			await store.resolveSelection(
				async () =>
					action !== 'add' && query.trim()
						? await playlistService.searchTrackInPlaylist(playlistId, query)
						: await playlistService.getPlaylistTracks(playlistId),
				(result) => {
					if (result.isErr()) {
						toastAndLogError(
							'获取播放列表歌曲失败',
							result.error,
							'UI.Playlist.Local',
						)

						return
					}

					const selected = state$.selected.peek()

					if (action === 'add') {
						openModal('BatchAddTracksToLocalPlaylist', {
							payloads: result.value
								.filter((track) => selected[track.id])
								.map((track) => ({
									track: { ...track, artistId: track.artist?.id },
									artist: track.artist!,
								})),
						})

						return
					}

					const next: Record<number, boolean> = {}

					for (const track of result.value) {
						if (action === 'all' || !selected[track.id]) next[track.id] = true
					}

					state$.selected.set(next)
				},
			)
		} catch (error) {
			toastAndLogError('批量操作失败', error, 'UI.Playlist.Local')
		}
	}

	function confirmRemove() {
		const ids = Object.keys(state$.selected.peek()).map(Number)

		if (!ids.length || !onRemove) return

		alert(
			'移除歌曲',
			'确定从播放列表移除这些歌曲？',
			[
				{ text: '取消' },
				{
					text: '确定',
					onPress: () => {
						onRemove(ids)
						store.exitSelection()
					},
				},
			],
			{ cancelable: true },
		)
	}

	return (
		<>
			<Appbar.Content
				title={`已选择\u2009${count}\u2009首`}
				onPress={onTitlePress}
			/>
			<Appbar.Action
				testID='local-playlist-select-all'
				icon='select-all'
				disabled={resolving}
				onPress={() => void runAction('all')}
			/>
			<Appbar.Action
				testID='local-playlist-invert-selection'
				icon='select-compare'
				disabled={resolving}
				onPress={() => void runAction('invert')}
			/>
			{onRemove && (
				<Appbar.Action
					testID='local-playlist-delete-selected'
					icon='trash-can'
					disabled={resolving}
					onPress={confirmRemove}
				/>
			)}
			<Appbar.Action
				testID='local-playlist-batch-add'
				icon='playlist-plus'
				disabled={resolving}
				onPress={() => void runAction('add')}
			/>
		</>
	)
}
