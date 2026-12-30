import { useRouter } from 'expo-router'

import { playlistKeys } from '@/hooks/queries/db/playlist'
import useAppStore from '@/hooks/stores/useAppStore'
import { useTracedMutation } from '@/hooks/utils/useTracedQuery'
import { ensureBBPlayerToken } from '@/lib/api/bbplayer/client'
import { queryClient } from '@/lib/config/queryClient'
import { CustomError } from '@/lib/errors'
import { playlistFacade } from '@/lib/facades/playlist'
import { sharedPlaylistFacade } from '@/lib/facades/sharedPlaylist'
import type {
	BatchSyncProgress,
	BatchSyncTarget,
	PlaylistSyncProgress,
} from '@/lib/facades/syncBilibiliPlaylist'
import { syncFacade } from '@/lib/facades/syncBilibiliPlaylist'
import { playlistService } from '@/lib/services/playlistService'
import type { Playlist } from '@/types/core/media'
import type { CreateArtistPayload } from '@/types/services/artist'
import type { UpdatePlaylistPayload } from '@/types/services/playlist'
import type { CreateTrackPayload } from '@/types/services/track'
import { toastAndLogError } from '@/utils/error-handling'
import toast from '@/utils/toast'

const SCOPE = 'Mutation.DB.Playlist'

queryClient.setMutationDefaults(['db', 'playlist'], {
	retry: false,
	networkMode: 'always',
})

// React Query 的 invalidateQueries 会直接在后台刷新当前页面活跃的查询，能满足咱们的需求。
// 只有当我们需要在 mutate 之后要跳转到另一个页面时，才需要去 invalidateQueries
export const usePlaylistSync = () => {
	return useTracedMutation({
		span: { name: 'playlist.sync' },
		mutationKey: ['db', 'playlist', 'sync'],
		mutationFn: async (
			{
				remoteSyncId,
				type,
				onProgress,
				expandMultiPage,
			}: {
				remoteSyncId: number
				type: Playlist['type']
				toastId?: string
				onProgress?: (progress: PlaylistSyncProgress) => void
				expandMultiPage?: boolean
			},
			{ span },
		) => {
			const result = await syncFacade.sync(
				remoteSyncId,
				type,
				onProgress,
				expandMultiPage,
				span,
			)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: async (id, { toastId }) => {
			toast.success('同步成功', { id: toastId })

			if (!id) return
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(id),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(id),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
			])
		},
		onError: (error, { remoteSyncId, type, toastId }) => {
			if (toastId) {
				toast.dismiss(toastId)
			}

			toastAndLogError(
				`同步播放列表失败: remoteSyncId=${remoteSyncId}, type=${type}`,
				error,
				SCOPE,
			)
		},
	})
}

/**
 * 依次同步多个来自 B 站的歌单。
 * 单个歌单失败不会让 mutation 失败，结果在返回值里，由调用方展示。
 */
export const useSyncAllFromBilibili = () => {
	return useTracedMutation({
		span: { name: 'playlist.sync_all' },
		mutationKey: ['db', 'playlist', 'syncAll'],
		mutationFn: (
			{
				targets,
				signal,
				onProgress,
			}: {
				targets: readonly BatchSyncTarget[]
				signal: AbortSignal
				onProgress?: (progress: BatchSyncProgress) => void
			},
			{ span },
		) => {
			const { expandMultiPageOnSync } = useAppStore.getState().settings

			return syncFacade.syncMany(targets, {
				// 还没选过就按不展开处理，和这些收藏夹现在的样子一致；是否展开留给单独同步时再问
				expandMultiPage: expandMultiPageOnSync ?? false,
				signal,
				onProgress,
				parent: span,
			})
		},
		onError: (error) => {
			toastAndLogError('同步全部歌单失败', error, SCOPE)
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: playlistKeys.all })
		},
	})
}

/**
 * 针对单个音轨，批量更新它所在的本地播放列表。
 * 当该 track 不存在时，会自动创建
 * 你可能并不需要直接使用此 mutation，请去使用 <AddVideoToLocalPlaylistModal /> 组件
 * @returns
 */
export const useUpdateTrackLocalPlaylists = () => {
	return useTracedMutation({
		span: { name: 'playlist.update_track_playlists' },
		mutationKey: ['db', 'playlist', 'updateTrackLocalPlaylists'],
		mutationFn: async (
			args: {
				toAddPlaylistIds: number[]
				toRemovePlaylistIds: number[]
				trackPayload: CreateTrackPayload
				artistPayload?: CreateArtistPayload | null
			},
			{ span },
		) => {
			const res = await playlistFacade
				.withTrace(span)
				.updateTrackLocalPlaylists(args)

			if (res.isErr()) throw res.error

			return res.value
		},
		onSuccess: async (trackId, { toAddPlaylistIds, toRemovePlaylistIds }) => {
			toast.success('操作成功')
			const promises: Promise<unknown>[] = []
			promises.push(
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistsContainingTrack(trackId),
				}),
			)
			promises.push(
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
			)

			for (const id of [...toAddPlaylistIds, ...toRemovePlaylistIds]) {
				promises.push(
					queryClient.invalidateQueries({
						queryKey: playlistKeys.playlistContents(id),
					}),
				)
				promises.push(
					queryClient.invalidateQueries({
						queryKey: playlistKeys.playlistMetadata(id),
					}),
				)
			}

			await Promise.all(promises)
		},
		onError: (error, { trackPayload }) =>
			toastAndLogError(
				`操作音频收藏位置失败: trackTitle=${trackPayload.title}`,
				error,
				SCOPE,
			),
	})
}

export const useDuplicatePlaylist = () => {
	return useTracedMutation({
		span: { name: 'playlist.duplicate' },
		mutationKey: ['db', 'playlist', 'duplicatePlaylist'],
		mutationFn: async (
			{
				playlistId,
				name,
			}: {
				playlistId: number
				name: string
			},
			{ span },
		) => {
			const result = await playlistFacade
				.withTrace(span)
				.duplicatePlaylist(playlistId, name)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: async () => {
			toast.success('复制成功')
			await queryClient.invalidateQueries({
				queryKey: playlistKeys.playlistLists(),
			})
		},
		onError: (error, { playlistId, name }) =>
			toastAndLogError(
				`复制播放列表失败: playlistId=${playlistId}, name=${name}`,
				error,
				SCOPE,
			),
	})
}

export const useEditPlaylistMetadata = () => {
	return useTracedMutation({
		span: { name: 'playlist.edit_metadata' },
		mutationKey: ['db', 'playlist', 'editPlaylistMetadata'],
		mutationFn: async (
			{
				playlistId,
				payload,
			}: {
				playlistId: number
				payload: UpdatePlaylistPayload
			},
			{ span },
		) => {
			if (playlistId === 0) return

			const result = await playlistFacade
				.withTrace(span)
				.updatePlaylistMetadata(playlistId, payload)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: async (_, variables) => {
			toast.success('操作成功')
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(variables.playlistId),
				}),
			])
		},
		onError: (error, { playlistId }) =>
			toastAndLogError(
				`修改播放列表信息失败：playlistId=${playlistId}`,
				error,
				SCOPE,
			),
	})
}

export const useDeletePlaylist = () => {
	return useTracedMutation({
		span: { name: 'playlist.delete' },
		mutationKey: ['db', 'playlist', 'deletePlaylist'],
		mutationFn: async ({ playlistId }: { playlistId: number }, { span }) => {
			// 共享歌单需要有效 token；本地歌单无需，若获取失败静默忽略
			try {
				await ensureBBPlayerToken()
			} catch {
				// local 歌单不需要 token，继续执行
			}

			const result = await playlistFacade
				.withTrace(span)
				.deletePlaylist(playlistId)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: (_, { playlistId }) => {
			toast.success('删除成功')
			// 取消被删歌单的在途查询：删除成功时详情页可能仍处于挂载状态，
			// 若不处理，重连/重取会在歌单已不存在时再次查询（BBPLAYER-76 / BBPLAYER-AG）
			void queryClient.cancelQueries({
				queryKey: playlistKeys.playlistContents(playlistId),
			})
			void queryClient.cancelQueries({
				queryKey: playlistKeys.playlistMetadata(playlistId),
			})
			// 注意不要 await：hook 级 onSuccess 会阻塞调用方的 onSuccess（如 router.back()），
			// 导致详情页迟迟不卸载，放大上面的竞态窗口
			void queryClient.invalidateQueries({
				queryKey: playlistKeys.playlistLists(),
			})
		},
		onError: (error, { playlistId }) =>
			toastAndLogError(
				`删除播放列表失败: playlistId=${playlistId}`,
				error,
				SCOPE,
			),
	})
}

export const useBatchDeleteTracksFromLocalPlaylist = () => {
	return useTracedMutation({
		span: { name: 'playlist.batch_remove_tracks' },
		mutationKey: ['db', 'playlist', 'batchDeleteTracksFromLocalPlaylist'],
		mutationFn: async (
			{
				trackIds,
				playlistId,
			}: {
				trackIds: number[]
				playlistId: number
			},
			{ span },
		) => {
			const result = await playlistFacade
				.withTrace(span)
				.removeTracksFromPlaylist(playlistId, trackIds)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: async (data, variables) => {
			toast.success('删除成功', {
				description:
					data.missingTrackIds.length !== 0
						? `但缺少了: ${data.missingTrackIds.toString()} (理论来说不应该出现此错误)`
						: undefined,
			})

			const promises = [
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(variables.playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(variables.playlistId),
				}),
			]

			for (const id of data.removedTrackIds) {
				promises.push(
					queryClient.invalidateQueries({
						queryKey: playlistKeys.playlistsContainingTrack(id),
					}),
				)
			}

			await Promise.all(promises)
		},
		onError: (error) =>
			toastAndLogError('从播放列表中删除 track 失败', error, SCOPE),
	})
}

export const useCreateNewLocalPlaylist = () => {
	return useTracedMutation({
		span: { name: 'playlist.create' },
		mutationKey: ['db', 'playlist', 'createNewLocalPlaylist'],
		mutationFn: async (
			payload: {
				title: string
				description?: string
				coverUrl?: string
			},
			{ span },
		) => {
			const result = await playlistService.withTrace(span).createPlaylist({
				...payload,
				type: 'local',
			})

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (playlist) => {
			toast.success('创建播放列表成功')
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(playlist.id),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(playlist.id),
				}),
			])
		},
		onError: (error) => toastAndLogError('创建播放列表失败', error, SCOPE),
	})
}

export const useMergePlaylists = () => {
	return useTracedMutation({
		span: { name: 'playlist.merge' },
		mutationKey: ['db', 'playlist', 'mergePlaylists'],
		mutationFn: async (
			{
				sourcePlaylistIds,
				title,
			}: {
				sourcePlaylistIds: number[]
				title: string
			},
			{ span },
		) => {
			const result = await playlistFacade
				.withTrace(span)
				.mergePlaylists(sourcePlaylistIds, title)

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (newPlaylistId) => {
			toast.success('动态合并歌单已创建')
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(newPlaylistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(newPlaylistId),
				}),
			])
		},
		onError: (error) => toastAndLogError('创建动态合并歌单失败', error, SCOPE),
	})
}

export const useAddDynamicPlaylistSources = () => {
	return useTracedMutation({
		span: { name: 'playlist.dynamic_sources_add' },
		mutationKey: ['db', 'playlist', 'addDynamicPlaylistSources'],
		mutationFn: async ({
			playlistId,
			sourcePlaylistIds,
		}: {
			playlistId: number
			sourcePlaylistIds: number[]
		}) => {
			const result = await playlistFacade.addDynamicPlaylistSources(
				playlistId,
				sourcePlaylistIds,
			)

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (addedCount, { playlistId }) => {
			toast.success(
				addedCount > 0
					? `已添加 ${addedCount} 个源歌单`
					: '所选歌单已在合并列表中',
			)
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.dynamicPlaylistSourceIds(playlistId),
				}),
			])
		},
		onError: (error) =>
			toastAndLogError('添加动态合并歌单来源失败', error, SCOPE),
	})
}

export const useReorderLocalPlaylistTrack = () => {
	return useTracedMutation({
		span: { name: 'playlist.reorder_track' },
		mutationKey: ['db', 'playlist', 'reorderLocalPlaylistTrack'],
		mutationFn: async (
			{
				playlistId,
				trackId,
				prevSortKey,
				nextSortKey,
			}: {
				playlistId: number
				trackId: number
				prevSortKey: string | null
				nextSortKey: string | null
			},
			{ span },
		) => {
			const result = await playlistFacade
				.withTrace(span)
				.reorderLocalPlaylistTrack(playlistId, {
					trackId,
					prevSortKey,
					nextSortKey,
				})

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (_, { playlistId }) => {
			await queryClient.invalidateQueries({
				queryKey: playlistKeys.playlistContents(playlistId),
			})
		},
		onError: (error) => toastAndLogError('重排序歌曲位置失败', error, SCOPE),
	})
}

/**
 * 批量添加 tracks 到本地播放列表
 * @param playlistId
 * @param payloads 应包含 track 和 artist，**artist 只能为 remote 来源**
 * @returns
 */
export const useBatchAddTracksToLocalPlaylist = () => {
	return useTracedMutation({
		span: { name: 'playlist.batch_add_tracks' },
		mutationKey: ['db', 'playlist', 'batchAddTracksToLocalPlaylist'],
		mutationFn: async (
			{
				playlistId,
				payloads,
			}: {
				playlistId: number
				payloads: { track: CreateTrackPayload; artist: CreateArtistPayload }[]
			},
			{ span },
		) => {
			const result = await playlistFacade
				.withTrace(span)
				.batchAddTracksToLocalPlaylist(playlistId, payloads)

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (trackIds, { playlistId }) => {
			toast.success('添加成功')

			const promises = [
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(playlistId),
				}),
			]

			for (const id of trackIds) {
				promises.push(
					queryClient.invalidateQueries({
						queryKey: playlistKeys.playlistsContainingTrack(id),
					}),
				)
			}

			await Promise.all(promises)
		},
		onError: (error) =>
			toastAndLogError('批量添加歌曲到播放列表失败', error, SCOPE),
	})
}

/**
 * 将本地歌单升级为共享歌单（启用分享）
 */
export const useEnableSharing = () => {
	return useTracedMutation({
		span: { name: 'shared_playlist.enable' },
		mutationKey: ['db', 'playlist', 'enableSharing'],
		mutationFn: async ({ playlistId }: { playlistId: number }) => {
			await ensureBBPlayerToken()
			const result = await sharedPlaylistFacade.enableSharing(playlistId)

			if (result.isErr()) {
				throw result.error
			}

			return result.value
		},
		onSuccess: async (_, { playlistId }) => {
			toast.success('已开启共享')
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(playlistId),
				}),
			])
		},
		onError: (error) => toastAndLogError('启用共享歌单失败', error, SCOPE),
	})
}

/**
 * 通过 shareId 订阅一个共享歌单
 */
export const useSubscribeToSharedPlaylist = () => {
	const router = useRouter()

	return useTracedMutation({
		span: { name: 'shared_playlist.subscribe' },
		mutationKey: ['db', 'playlist', 'subscribeToSharedPlaylist'],
		mutationFn: async ({
			shareId,
			inviteCode,
		}: {
			shareId: string
			inviteCode?: string
		}) => {
			await ensureBBPlayerToken()

			const result = await sharedPlaylistFacade.subscribeToPlaylist({
				shareId,
				inviteCode,
			})

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async ({ localPlaylistId }) => {
			toast.success('订阅成功')
			await queryClient.invalidateQueries({
				queryKey: playlistKeys.playlistLists(),
			})
			router.navigate({
				pathname: '/playlist/local/[id]',
				params: { id: String(localPlaylistId) },
			})
		},
		onError: (error) => toastAndLogError('订阅共享歌单失败', error, SCOPE),
	})
}

/**
 * 拉取共享歌单的增量变更
 */
export const usePullSharedPlaylist = () => {
	return useTracedMutation({
		span: { name: 'shared_playlist.pull' },
		mutationKey: ['db', 'playlist', 'pullSharedPlaylist'],
		mutationFn: async ({ playlistId }: { playlistId: number }) => {
			await ensureBBPlayerToken()
			const result = await sharedPlaylistFacade.pullChanges(playlistId)

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (_, { playlistId }) => {
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistContents(playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistMetadata(playlistId),
				}),
				queryClient.invalidateQueries({
					queryKey: playlistKeys.playlistLists(),
				}),
			])
		},
		onError: (error, { playlistId }) => {
			if (
				error instanceof CustomError &&
				error.type === 'SharedPlaylistDeleted'
			) {
				// 交由调用方处理删除逻辑，这里静默
				return
			}

			toastAndLogError(
				`拉取共享歌单失败: playlistId=${playlistId}`,
				error,
				SCOPE,
			)
		},
	})
}

export const useRotateEditorInviteCode = () => {
	return useTracedMutation({
		span: { name: 'shared_playlist.rotate_editor_invite' },
		mutationKey: ['db', 'playlist', 'editorInvite', 'rotate'],
		mutationFn: async ({ shareId }: { shareId: string }) => {
			const result = await sharedPlaylistFacade.rotateEditorInviteCode(shareId)

			if (result.isErr()) throw result.error

			return result.value
		},
		onSuccess: async (data, { shareId }) => {
			await queryClient.invalidateQueries({
				queryKey: playlistKeys.editorInviteCode(shareId),
			})

			return data
		},
		onError: (error) => toastAndLogError('生成编辑者邀请码失败', error, SCOPE),
	})
}
