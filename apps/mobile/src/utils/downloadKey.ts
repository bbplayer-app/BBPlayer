import type { Track } from '@/types/core/media'

export function downloadKey(track: Track) {
	return track.playbackRange?.sourceKey ?? track.uniqueKey
}
