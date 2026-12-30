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

function timeTag(ms: number) {
	const minutes = Math.floor(ms / 60000)
	const seconds = Math.floor(ms / 1000) % 60

	return `${minutes}:${String(seconds).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

/** Give the editor a segment-local SPL copy so edits never write source times under a segment key. */
export function inheritSegmentLyrics(
	source: LyricFileData,
	range: PlaybackRange,
	uniqueKey: string,
): LyricFileData | undefined {
	if (source.manualSkip || !source.lrc) return undefined

	const offsetMs = Math.round((source.misc?.userOffset ?? 0) * 1000)

	const lines = clipTimedLines(
		playbackLyricLines(source),
		range.startMs - offsetMs,
		range.endMs - offsetMs,
	)

	if (!lines.some((line) => line.content.trim())) return undefined

	const main: string[] = []
	const translations: string[] = []
	const romaji: string[] = []

	// SPL treats duplicate timestamps as translations. Overlapping cues may
	// all start at zero after clipping, so give each its own millisecond.
	let previousStart = -1

	for (const [index, line] of lines.entries()) {
		const start = Math.max(line.startTime, previousStart + 1)
		previousStart = start
		const tag = `[${timeTag(start)}]`

		const content = line.isDynamic
			? line.spans
					.map(
						(span) =>
							`<${timeTag(Math.max(start, span.startTime))}>${span.text}<${timeTag(Math.max(start, span.endTime))}>`,
					)
					.join('')
			: line.content

		// SPL infers static ends from the next cue, or adds 10 s at EOF.
		const needsEnd =
			!line.isDynamic && line.endTime !== lines[index + 1]?.startTime

		main.push(tag + content + (needsEnd ? `<${timeTag(line.endTime)}>` : ''))

		if (line.translation) translations.push(tag + line.translation)

		if (line.romaji) romaji.push(tag + line.romaji)

		if (!line.translation && !line.romaji) main.push(...line.translations)
	}

	return {
		id: uniqueKey,
		updateTime: source.updateTime,
		lrc: main.join('\n'),
		tlyric: translations.join('\n') || undefined,
		romalrc: romaji.join('\n') || undefined,
	}
}
