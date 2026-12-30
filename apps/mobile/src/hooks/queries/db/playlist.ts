import { keepPreviousData, skipToken } from '@tanstack/react-query'
import { and, count, eq, like } from 'drizzle-orm'

import {
	DEFAULT_PLAYLIST_SORT,
	type PlaylistSort,
} from '@/features/playlist/local/sort'
import useAppStore from '@/hooks/stores/useAppStore'
import {
	useTracedInfiniteQuery,
	useTracedQuery,
} from '@/hooks/utils/useTracedQuery'
import { queryClient } from '@/lib/config/queryClient'
import db from '@/lib/db/db'
import { playlistTracks, tracks } from '@/lib/db/schema'
import { ServiceError } from '@/lib/errors'
import { sharedPlaylistFacade } from '@/lib/facades/sharedPlaylist'
import {
	type PlaylistTracksCursor,
	playlistService,
} from '@/lib/services/playlistService'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

queryClient.setQueryDefaults(['db', 'playlists'], {
	// 本地数据库查询和网络无关，网络恢复时重查只会在后台把 JS 线程堵住
	refetchOnReconnect: false,
	retry: false,
	staleTime: 0,
	networkMode: 'always',
})

export const playlistKeys = {
	all: ['db', 'playlists'] as const,
	playlistLists: () => [...playlistKeys.all, 'playlistLists'] as const,
	playlistContents: (playlistId: number) =>
		[...playlistKeys.all, 'playlistContents', playlistId] as const,
	playlistAllContents: (playlistId: number) =>
		[...playlistKeys.playlistContents(playlistId), 'all'] as const,
	playlistMetadata: (playlistId: number) =>
		[...playlistKeys.all, 'playlistMetadata', playlistId] as const,
	dynamicPlaylistSourceIds: (playlistId: number) =>
		[...playlistKeys.all, 'dynamicPlaylistSourceIds', playlistId] as const,
	playlistsContainingTrack: (id: number | string | undefined) =>
		[...playlistKeys.all, 'playlistsContainingTrack', id] as const,
	containsTrack: (playlistId: number, uniqueKey: string | undefined) =>
		[
			...playlistKeys.playlistContents(playlistId),
			'containsTrack',
			uniqueKey,
		] as const,
	searchTracksInPlaylist: (
		playlistId: number,
		query: string,
		sort: PlaylistSort,
	) =>
		[
			...playlistKeys.all,
			'searchTracksInPlaylist',
			playlistId,
			query,
			sort,
		] as const,
	searchPlaylists: (query: string) =>
		[...playlistKeys.all, 'searchPlaylists', query] as const,
	playlistContentsInfinite: (
		playlistId: number,
		limit: number,
		initialLimit?: number,
		sort = DEFAULT_PLAYLIST_SORT,
	) =>
		[
			...playlistKeys.playlistContents(playlistId),
			'infinite',
			limit,
			initialLimit,
			sort,
		] as const,
	editorInviteCode: (shareId: string) =>
		[...playlistKeys.all, 'editorInviteCode', shareId] as const,
	playlistByShareId: (shareId: string) =>
		[...playlistKeys.all, 'byShareId', shareId] as const,
}

export const usePlaylistLists = () => {
	return useTracedQuery({
		span: { name: 'playlist.list' },
		queryKey: playlistKeys.playlistLists(),
		queryFn: ({ span }) =>
			returnOrThrowAsync(playlistService.withTrace(span).getAllPlaylists()),
	})
}

export const useDynamicPlaylistSourceIds = (playlistId?: number) => {
	return useTracedQuery({
		span: { name: 'playlist.dynamic_source_ids' },
		queryKey: playlistKeys.dynamicPlaylistSourceIds(playlistId ?? -1),
		queryFn: ({ span }) =>
			returnOrThrowAsync(
				playlistService
					.withTrace(span)
					.getDynamicPlaylistSourceIds(playlistId ?? -1),
			),
		enabled: playlistId !== undefined,
	})
}

export const usePlaylistContents = (playlistId: number, enabled = true) => {
	return useTracedQuery({
		span: { name: 'playlist.contents' },
		queryKey: playlistKeys.playlistAllContents(playlistId),
		queryFn: ({ span }) =>
			returnOrThrowAsync(
				playlistService.withTrace(span).getPlaylistTracks(playlistId),
			),
		enabled,
	})
}

export const useVirtualTrackCount = (playlistId: number, enabled: boolean) => {
	return useTracedQuery({
		span: { name: 'playlist.virtual_track_count' },
		queryKey: [
			...playlistKeys.playlistContents(playlistId),
			'virtualTrackCount',
		],
		enabled,
		queryFn: async () => {
			const [row] = await db
				.select({ total: count() })
				.from(playlistTracks)
				.innerJoin(tracks, eq(playlistTracks.trackId, tracks.id))
				.where(
					and(
						eq(playlistTracks.playlistId, playlistId),
						like(tracks.uniqueKey, 'segment::%'),
					),
				)

			return row.total
		},
	})
}

export const usePlaylistMetadata = (playlistId: number) => {
	return useTracedQuery({
		span: { name: 'playlist.metadata' },
		queryKey: playlistKeys.playlistMetadata(playlistId),
		queryFn: async ({ span }) => {
			const result = await playlistService
				.withTrace(span)
				.getPlaylistMetadata(playlistId)

			if (result.isErr()) throw result.error

			// service 在歌单不存在时返回 undefined，而 React Query 不接受 queryFn
			// 返回 undefined（会抛错），因此统一转成 null，交由页面按「不存在」处理
			return result.value ?? null
		},
	})
}

export const usePlaylistsContainingTrack = (uniqueKey: string | undefined) => {
	return useTracedQuery({
		span: { name: 'playlist.local_containing_track' },
		queryKey: playlistKeys.playlistsContainingTrack(uniqueKey),
		queryFn:
			uniqueKey !== undefined
				? ({ span }) =>
						returnOrThrowAsync(
							playlistService
								.withTrace(span)
								.getLocalPlaylistsContainingTrackByUniqueKey(uniqueKey),
						)
				: skipToken,
		enabled: uniqueKey !== undefined,
	})
}

export const usePlaylistContainsTrack = (
	playlistId: number,
	uniqueKey: string | undefined,
) => {
	return useTracedQuery({
		span: { name: 'playlist.contains_track' },
		queryKey: playlistKeys.containsTrack(playlistId, uniqueKey),
		queryFn:
			uniqueKey !== undefined
				? ({ span }) =>
						returnOrThrowAsync(
							playlistService
								.withTrace(span)
								.containsTrack(playlistId, uniqueKey),
						)
				: skipToken,
		enabled: uniqueKey !== undefined,
	})
}

export const useSearchTracksInPlaylist = (
	playlistId: number,
	query: string,
	startSearch: boolean,
	sort = DEFAULT_PLAYLIST_SORT,
) => {
	return useTracedQuery({
		span: { name: 'playlist.search_tracks' },
		queryKey: playlistKeys.searchTracksInPlaylist(playlistId, query, sort),
		queryFn: ({ span }) =>
			returnOrThrowAsync(
				playlistService
					.withTrace(span)
					.searchTrackInPlaylist(playlistId, query, sort),
			),
		enabled: !!query.trim() && startSearch,
		placeholderData: keepPreviousData,
	})
}

export const useSearchPlaylists = (query: string, enabled: boolean) => {
	return useTracedQuery({
		span: { name: 'playlist.search' },
		queryKey: playlistKeys.searchPlaylists(query),
		queryFn: ({ span }) =>
			returnOrThrowAsync(
				playlistService.withTrace(span).searchPlaylists(query),
			),
		enabled: enabled && !!query.trim(),
		placeholderData: keepPreviousData,
	})
}

export const usePlaylistContentsInfinite = (
	playlistId: number,
	limit: number,
	initialLimit?: number,
	sort = DEFAULT_PLAYLIST_SORT,
) => {
	return useTracedInfiniteQuery({
		span: { name: 'playlist.contents_paginated' },
		queryKey: playlistKeys.playlistContentsInfinite(
			playlistId,
			limit,
			initialLimit,
			sort,
		),
		queryFn: async ({ pageParam, span }) => {
			const result = await playlistService
				.withTrace(span)
				.getPlaylistTracksPaginated({
					playlistId,
					limit,
					initialLimit,
					cursor: pageParam,
					sort,
				})

			if (result.isErr()) {
				// 歌单在查询发起后被删除（例如删除后页面尚未卸载时又触发了重取）
				// 属于预期内的竞态，这里按空歌单处理，不作为错误上报
				if (
					result.error instanceof ServiceError &&
					result.error.type === 'PlaylistNotFound'
				) {
					return { tracks: [], sortKeys: [], nextCursor: undefined }
				}

				throw result.error
			}

			return result.value
		},
		getNextPageParam: (lastPage) => lastPage.nextCursor,
		initialPageParam: undefined as PlaylistTracksCursor | undefined,
		gcTime: 0,
	})
}

export const usePlaylistByShareId = (shareId?: string) => {
	return useTracedQuery({
		span: { name: 'playlist.by_share_id' },
		queryKey: playlistKeys.playlistByShareId(shareId ?? ''),
		queryFn: shareId
			? ({ span }) =>
					returnOrThrowAsync(
						playlistService.withTrace(span).findPlaylistByShareId(shareId),
					)
			: skipToken,
		enabled: !!shareId,
	})
}

export const useEditorInviteCode = (shareId?: string | null) => {
	const hasToken = useAppStore((state) => !!state.bbplayerToken)
	const enabled = !!shareId && hasToken

	return useTracedQuery({
		span: { name: 'shared_playlist.editor_invite_code' },
		queryKey: playlistKeys.editorInviteCode(shareId ?? ''),
		queryFn: enabled
			? () =>
					returnOrThrowAsync(sharedPlaylistFacade.getEditorInviteCode(shareId))
			: skipToken,
		select: (result) => result.editorInviteCode ?? null,
		enabled,
		// 邀请码来自后端，网络恢复时需要重新拉取
		refetchOnReconnect: true,
	})
}
