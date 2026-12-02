import { useState, useLayoutEffect, useCallback } from 'react'

import { type Track, Orpheus } from '../ExpoOrpheusModule'

import { useCurrentTrack } from './useCurrentTrack'

export function useAdjacentTracks() {
	const currentTrack = useCurrentTrack()

	const [adjacent, setAdjacent] = useState<{
		previous: Track | null
		next: Track | null
	}>({ previous: null, next: null })

	const refresh = useCallback(() => {
		Orpheus.getAdjacentTracks()
			.then(setAdjacent)
			.catch((e) => console.warn('获取相邻曲目失败', e))
	}, [])

	useLayoutEffect(() => {
		refresh()
	}, [currentTrack.track?.id, refresh])

	return { adjacent, refresh }
}
