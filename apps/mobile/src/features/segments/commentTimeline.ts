import { decode } from 'he'

import {
	normalizeChapters,
	type VideoViewPoint,
} from '@/features/player/utils/chapters'

import { parseTimestamp, type SegmentRange } from './timeline'

export type ImportChapter = SegmentRange & { title: string; excluded?: boolean }

// Only standalone cues. A song with a spoken introduction stays selected.
function isInterlude(title: string) {
	const cue = title
		.replace(/\s*◆?\([^()]*\)$/, '')
		.replace(/[×#]?\s*\d+$/, '')
		.trim()

	return (
		/^(?:安可|中场|中場|返场|返場|互动|互動|跨年)?(?:mc|发言|發言)$/i.test(
			cue,
		) ||
		/^(?:互动|互動|[a-z]+['’]s\s+)?talk(?:ing)?(?: time)?$/i.test(cue) ||
		/^(?:开场)?(?:vcr|vlog|幕[间間](?:映像)?(?:\s*\/\s*intermission)?|场间视频|場間視頻)$/i.test(
			cue,
		) ||
		/^(?:中[场場]|过场(?:影片)?|转场|串[场場]|聊天|互动|互動|开箱|介紹)(?:环节|環節)?$/.test(
			cue,
		) ||
		/^(?:自我介[绍紹]|(?:乐队|成员)介绍|开头对话|合影|大合照|谢幕(?:退场)?|致谢|感谢致辞|感謝致辭)$/.test(
			cue,
		)
	)
}

const clock = /(?:\d{1,2}:)?\d{1,3}:[0-5]\d/

const marker = new RegExp(
	'(^|[^0-9:])(' +
		clock.source +
		')(?![0-9]|:[0-9])(?:\\s*(?:-->|[-–—~～至]+)\\s*(' +
		clock.source +
		'))?',
	'g',
)

const pageHeading = /^p\s*(\d+)\s*:?$/i

function cleanTitle(raw: string) {
	return raw
		.trim()
		.replace(/^[】)>）\]＞\s:—–\-|]+/, '')
		.replace(/^(?:【\d+】|\d+\s*[.、~])\s*/, '')
		.replace(/\s+BV[a-zA-Z0-9]{10}$/, '')
		.replace(/^(?:《(.+)》|【(.+)】|「(.+)」)$/, '$1$2$3')
		.replace(/[\s◆—–\-|]+$/g, '')
		.trim()
}

function readMarkers(text: string, page: number, multiPage: boolean) {
	const lines = decode(text)
		.normalize('NFKC')
		.replace(/[\u200b-\u200f\ufeff]/g, '')
		.replace(/(\d):[ \t]+(?=\d{2})/g, '$1:')
		.replace(/(^|\s)(\d{1,3})\.([0-5]\d)(?=\s|$)/gm, '$1$2:$3')
		.split(/\r?\n/)
		.map((line) => line.trim())

	const points: { startMs: number; endMs?: number; title: string }[] = []
	const hasPages = lines.some((line) => pageHeading.test(line))

	const hasHalves =
		multiPage && !hasPages && lines.some((line) => /^下半场:?$/.test(line))

	let active = !hasPages && (!hasHalves || page === 1)
	let previous = ''

	for (const line of lines) {
		const header = pageHeading.exec(line)

		if (header || (hasHalves && /^下半场:?$/.test(line))) {
			active = (header ? Number(header[1]) : 2) === page
			previous = ''
			continue
		}

		if (!active || !line) continue

		// A timestamp inside a song's annotation is not another track.
		const matches = [...line.matchAll(marker)].filter(
			(match, index) =>
				index === 0 ||
				!/\([^()]*$/.test(line.slice(0, match.index + match[1].length)),
		)

		if (!matches.length) {
			previous = line
			continue
		}

		for (const [i, match] of matches.entries()) {
			const [, prefix, start, end] = match
			const next = matches[i + 1]
			const before = i === 0 ? line.slice(0, match.index + prefix.length) : ''

			const after = line.slice(
				match.index + match[0].length,
				next && next.index + next[1].length,
			)

			const leading = cleanTitle(before.trimEnd().replace(/[【([]$/, ''))
			const trailing = cleanTitle(after)

			const title =
				leading && !/^\d+[.#、]?$/.test(leading)
					? leading
					: trailing || previous

			const startMs = parseTimestamp(start)
			const prior = points.at(-1)

			if (prior?.startMs === startMs && !prior.endMs && !end) {
				if (title) prior.title = cleanTitle(title)
				continue
			}

			points.push({
				startMs,
				endMs: end ? parseTimestamp(end) : undefined,
				title: cleanTitle(title),
			})
		}

		previous = ''
	}

	return points
}

const sourcePriority = {
	官方章节: 9,
	视频简介: 6,
	置顶评论: 3,
	热门评论: 0,
}

type Source = keyof typeof sourcePriority

interface TimelineSources {
	durationMs: number
	page: number | undefined
	multiPage: boolean
	videoTitle: string
	points?: VideoViewPoint[]
	description?: string
	pinned: string[]
	hot: string[]
}

function scoreTimeline(
	chapters: ImportChapter[],
	durationMs: number,
	source: Source,
) {
	const minSongs = source === '官方章节' ? 2 : 3

	if (chapters.length < minSongs || chapters[0].startMs > durationMs * 0.2)
		return

	let covered = 0
	let previousEnd = 0

	for (const [i, chapter] of chapters.entries()) {
		const { startMs, endMs } = chapter

		if (
			!(startMs >= 0 && startMs < endMs && endMs <= durationMs) ||
			(i > 0 && startMs <= chapters[i - 1].startMs)
		)
			return

		// Count overlapping spans only once.
		covered += Math.max(0, endMs - Math.max(startMs, previousEnd))
		previousEnd = Math.max(previousEnd, endMs)
	}

	const songs = chapters.filter((c) => !c.excluded)
	const coverage = covered / durationMs

	if (coverage < 0.6 || songs.length < minSongs) return

	const typical =
		songs.filter(
			(c) => c.endMs - c.startMs >= 90000 && c.endMs - c.startMs <= 540000,
		).length / songs.length

	const named =
		songs.filter(
			(c) =>
				c.title.length <= 36 &&
				/[\p{L}\p{N}]/u.test(c.title) &&
				!/^(?:第?\d+[章节段]|上半场|下半场|章节\s*\d+)$/u.test(c.title),
		).length / songs.length

	if (typical < 0.45 || named < 0.65) return

	// Prefer authoritative sources for comparable timelines, but let more
	// complete track lists beat coarse chapter divisions.
	return (
		40 * typical +
		25 * named +
		32 * coverage +
		Math.min(12, songs.length) +
		(songs.length < chapters.length ? 4 : 0) +
		sourcePriority[source]
	)
}

export function findBestTimeline({
	durationMs,
	page,
	multiPage,
	videoTitle,
	points,
	description,
	pinned,
	hot,
}: TimelineSources) {
	let best: { source: Source; chapters: ImportChapter[] } | undefined
	let bestScore = -1

	function consider(source: Source, chapters: ImportChapter[]) {
		const score = scoreTimeline(chapters, durationMs, source)

		if (score !== undefined && score > bestScore) {
			bestScore = score
			best = { source, chapters }
		}
	}

	const official = normalizeChapters(points, durationMs / 1000).map(
		(chapter) => ({
			title: chapter.title,
			startMs: Math.round(chapter.startSeconds * 1000),
			endMs: Math.round(chapter.endSeconds * 1000),
			excluded: isInterlude(chapter.title.normalize('NFKC').trim()),
		}),
	)

	consider('官方章节', official)

	if (
		!page ||
		/全流程|攻略|对谈|播客|解说|一口气看完|实况通关|访谈|对话|探展/.test(
			videoTitle,
		)
	)
		return best

	const seen = new Set<string>()

	for (const [source, messages] of [
		['视频简介', description ? [description] : []],
		['置顶评论', pinned],
		['热门评论', hot],
	] as const) {
		for (const text of messages) {
			if (seen.has(text)) continue
			seen.add(text)
			const markers = readMarkers(text, page, multiPage)
			const last = markers.at(-1)

			// A missing end is inferred from the video, so guard against partial lists.
			if (
				!last ||
				(!last.endMs &&
					last.startMs < durationMs * 0.8 &&
					durationMs - last.startMs > 540000)
			)
				continue

			consider(
				source,
				markers.map(({ startMs, endMs, title }, i) => ({
					startMs,
					endMs: endMs ?? markers[i + 1]?.startMs ?? durationMs,
					title,
					excluded: isInterlude(title),
				})),
			)
		}
	}

	return best
}
