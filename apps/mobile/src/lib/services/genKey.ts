import type { Result } from 'neverthrow'
import { err, ok } from 'neverthrow'

import type { ServiceError } from '@/lib/errors'
import { createValidationError } from '@/lib/errors/service'
import type { TrackSourceData } from '@/types/services/track'

export default function generateUniqueTrackKey(
	payload: TrackSourceData,
): Result<string, ServiceError> {
	if (payload.playbackRange?.segmentId) {
		return ok(`segment::${payload.playbackRange.segmentId}`)
	}

	switch (payload.source) {
		case 'bilibili': {
			const biliMeta = payload.bilibiliMetadata

			if (!biliMeta.bvid) {
				return err(createValidationError('bvid 不存在'))
			}

			return biliMeta.isMultiPage
				? ok(`${payload.source}::${biliMeta.bvid}::${biliMeta.cid}`)
				: ok(`${payload.source}::${biliMeta.bvid}`)
		}

		case 'local': {
			return payload.localMetadata.localPath
				? ok(`local::${encodeURIComponent(payload.localMetadata.localPath)}`)
				: err(createValidationError('本地音频路径不存在'))
		}

		default:
			return err(
				createValidationError(
					`未知的 Track source: ${(payload as TrackSourceData).source}}`,
				),
			)
	}
}
