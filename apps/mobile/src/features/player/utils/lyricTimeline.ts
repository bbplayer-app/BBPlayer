import { parseAndMergeLyrics, type LyricLine } from '@bbplayer/splash'

import type { PlaybackRange } from '@/types/core/media'
import type { LyricFileData } from '@/types/player/lyrics'

/** Both lines and SPL word spans use absolute milliseconds. */
export function clipTimedLines(
	lines: LyricLine[],
	startMs: number,
	endMs: number,
): LyricLine[] {
	const clipped: LyricLine[] = []

	for (const line of lines) {
		const startTime = Math.max(line.startTime, startMs) - startMs
		const endTime = Math.min(line.endTime, endMs) - startMs

		if (endTime <= startTime) continue

		const spans = line.spans.flatMap((span) => {
			const start = Math.max(startTime, span.startTime - startMs)
			const end = Math.min(endTime, span.endTime - startMs)

			if (end <= start) return []

			return [
				{ ...span, startTime: start, endTime: end, duration: end - start },
			]
		})

		if (line.isDynamic && !spans.length && line.content) continue

		clipped.push({
			...line,
			startTime,
			endTime,
			spans,
			content: line.isDynamic
				? spans.map((span) => span.text).join('')
				: line.content,
		})
	}

	return clipped
}

export function playbackLyricLines(
	lyrics: LyricFileData,
	range?: PlaybackRange | null,
	offset = lyrics.misc?.userOffset ?? 0,
): LyricLine[] {
	if (!lyrics.lrc) return []

	const lines = parseAndMergeLyrics({
		lrc: lyrics.lrc,
		tlyric: lyrics.tlyric,
		romalrc: lyrics.romalrc,
	})

	return clipPlaybackLyrics(lines, range, offset)
}

export function clipPlaybackLyrics(
	lines: LyricLine[],
	range?: PlaybackRange | null,
	offset = 0,
) {
	if (!range) return lines

	// Independent matches already start at zero. Apply the offset before
	// clipping so cues shifted across either boundary are included correctly.
	const start =
		(range.segmentId ? 0 : range.startMs) - Math.round(offset * 1000)

	return clipTimedLines(lines, start, start + (range.endMs - range.startMs))
}
