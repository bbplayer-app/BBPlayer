import {
	DownloadState,
	Orpheus,
	type Track as OrpheusTrack,
} from '@bbplayer/orpheus'
import { sql } from 'drizzle-orm'

import db from '@/lib/db/db'
import type { Track } from '@/types/core/media'
import { downloadKey } from '@/utils/downloadKey'
import { getInternalPlayUri } from '@/utils/player'

// 下载任务代表完整音源。片段可单独改名，即使歌单里只有片段也优先使用原曲信息。
export async function buildDownloads(tracks: Track[]) {
	const sources = new Map<string, Track>()

	for (const track of tracks) {
		if (track.source === 'local' || !track.bilibiliMetadata.videoIsValid)
			continue
		const key = downloadKey(track)

		if (!sources.has(key) || track.uniqueKey === key) sources.set(key, track)
	}

	const missing: string[] = []

	for (const [key, track] of sources) {
		if (key !== track.uniqueKey) missing.push(key)
	}

	const originals = missing.length
		? await db.query.tracks.findMany({
				where: {
					RAW: (row) =>
						sql`${row.uniqueKey} IN (SELECT value FROM json_each(${JSON.stringify(missing)}))`,
				},
				columns: { uniqueKey: true, title: true, coverUrl: true },
				with: { artist: { columns: { name: true } } },
			})
		: []

	const byKey = new Map(originals.map((row) => [row.uniqueKey, row]))
	const downloads: OrpheusTrack[] = []

	for (const [id, track] of sources) {
		const url = getInternalPlayUri(track)

		if (!url) continue
		const metadata = byKey.get(id) ?? track
		downloads.push({
			id,
			url,
			title: metadata.title,
			artist: metadata.artist?.name,
			artwork: metadata.coverUrl ?? undefined,
			duration: track.playbackRange?.sourceDuration ?? track.duration,
		})
	}

	return downloads
}

export async function downloadFullTrack(track: Track) {
	const [download] = await buildDownloads([track])

	if (!download) throw new Error('无法获取原曲下载地址')
	await Orpheus.downloadTrack(download)
}

export function playableOfflineKeysFor(
	tracks: Track[],
	status: Record<string, DownloadState> | undefined,
) {
	const playable = new Set<string>()
	const byUri = new Map<string, string[]>()

	for (const track of tracks) {
		if (
			track.source === 'local' ||
			status?.[downloadKey(track)] === DownloadState.COMPLETED
		) {
			playable.add(track.uniqueKey)
			continue
		}

		const uri = getInternalPlayUri(track)

		if (!uri) continue
		const keys = byUri.get(uri)

		if (keys) keys.push(track.uniqueKey)
		else byUri.set(uri, [track.uniqueKey])
	}

	if (byUri.size) {
		for (const uri of Orpheus.getLruCachedUris([...byUri.keys()])) {
			for (const key of byUri.get(uri) ?? []) playable.add(key)
		}
	}

	return playable
}
