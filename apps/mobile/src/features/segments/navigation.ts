import { Icon } from '@expo/ui'
import { router } from 'expo-router'

import { syncFacade } from '@/lib/facades/syncBilibiliPlaylist'
import type { Track } from '@/types/core/media'
import { toastAndLogError } from '@/utils/error-handling'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

const scissors = Icon.select({
	ios: 'scissors',
	android: import('@expo/material-symbols/content_cut.xml'),
})

export async function openSegmentEditor(track: Track, remote = false) {
	try {
		const stored = remote
			? await returnOrThrowAsync(syncFacade.addTrackToLocal(track))
			: track

		router.push({
			pathname: '/track-segments',
			params: { trackId: String(stored.id) },
		})
	} catch (error) {
		toastAndLogError('打开曲目切分失败', error, 'Segments.Open')
	}
}

export function segmentMenuItem(track: Track, remote = false) {
	return {
		title: '曲目切分与 AB 循环',
		testID: 'track-menu-segments',
		leadingIcon: scissors,
		onPress: () => openSegmentEditor(track, remote),
	}
}
