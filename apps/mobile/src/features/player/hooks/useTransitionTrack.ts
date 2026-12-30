import type { Track as OrpheusTrack } from '@bbplayer/orpheus'
import { useEffect, useState } from 'react'

import { usePlayerStore } from '@/hooks/stores/usePlayerStore'
import { trackService } from '@/lib/services/trackService'

const CACHE_LIMIT = 16

const cache = new Map<string, OrpheusTrack>()
const inflight = new Map<string, Promise<OrpheusTrack | undefined>>()

function rememberTrack(track: OrpheusTrack) {
	cache.delete(track.id)
	cache.set(track.id, track)

	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next()

		if (!oldest.done) cache.delete(oldest.value)
	}
}

async function fetchTransitionTrack(
	trackId: string,
): Promise<OrpheusTrack | undefined> {
	const cached = cache.get(trackId)

	if (cached) return cached

	const pending = inflight.get(trackId)

	if (pending) return pending

	const task = (async () => {
		try {
			const result = await trackService.getTrackByUniqueKey(trackId)

			if (result.isErr()) return undefined

			const track = result.value

			const displayTrack: OrpheusTrack = {
				id: track.uniqueKey,
				url: '',
				title: track.title,
				artist: track.artist?.name,
				artwork: track.coverUrl ?? undefined,
				duration: track.duration,
			}

			rememberTrack(displayTrack)

			return displayTrack
		} catch {
			return undefined
		} finally {
			inflight.delete(trackId)
		}
	})()

	inflight.set(trackId, task)

	return task
}

/**
 * 过渡面板只需要下一首的标题、封面和时长，单独按 uniqueKey 查一次本地库，
 * 不要为了这一行去读回整个播放队列。
 */
export function prefetchTransitionTrack(trackId: string | null | undefined) {
	if (!trackId) return

	if (usePlayerStore.getState().orpheusTrack?.id === trackId) return

	void fetchTransitionTrack(trackId)
}

export function useTransitionTrack(trackId: string | null | undefined) {
	const currentTrack = usePlayerStore((state) => state.orpheusTrack)
	const isCurrent = !!trackId && currentTrack?.id === trackId

	const [track, setTrack] = useState<OrpheusTrack | undefined>(() =>
		trackId ? cache.get(trackId) : undefined,
	)

	useEffect(() => {
		if (!trackId || isCurrent) return

		if (cache.has(trackId)) return

		let cancelled = false

		void fetchTransitionTrack(trackId).then((result) => {
			if (!cancelled) setTrack(result)
		})

		return () => {
			cancelled = true
		}
	}, [trackId, isCurrent])

	if (isCurrent) return currentTrack

	if (track?.id === trackId) return track

	return trackId ? cache.get(trackId) : undefined
}
