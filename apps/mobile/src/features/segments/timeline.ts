export interface SegmentRange {
	startMs: number
	endMs: number
}

export interface SegmentDraft extends SegmentRange {
	title: string
	artistName: string
	coverUrl: string | null
}

function pad(n: number) {
	'worklet'

	return String(n).padStart(2, '0')
}

export function formatTimestamp(
	ms: number,
	precision: 'second' | 'tenth' = 'tenth',
) {
	'worklet'
	const seconds = Math.floor(ms / 1000)
	const minutes = Math.floor(seconds / 60)
	const hours = Math.floor(minutes / 60)
	const prefix = hours ? `${hours}:` : ''

	const fraction =
		precision === 'tenth' ? '.' + Math.floor((ms % 1000) / 100) : ''

	return prefix + pad(minutes % 60) + ':' + pad(seconds % 60) + fraction
}

const timestamp = /^(?:(\d+):)?(\d+):([0-5]?\d)(?:[.,](\d{1,3}))?$/

export function parseTimestamp(text: string) {
	const match = timestamp.exec(text.trim().replaceAll('：', ':'))

	if (!match) return NaN
	const [, hours, minutes, seconds, fraction = ''] = match

	if (hours && Number(minutes) >= 60) return NaN

	return (
		((Number(hours ?? 0) * 60 + Number(minutes)) * 60 + Number(seconds)) *
			1000 +
		Number(fraction.padEnd(3, '0'))
	)
}

// Display tenths without quantizing untouched values when saving a form.
export function readTimeInput(text: string, original: number) {
	return text === formatTimestamp(original) ? original : parseTimestamp(text)
}

export function describeDuration(ms: number) {
	if (ms < 100) return '不足 0.1 秒'

	if (ms < 1000) return Math.floor(ms / 100) / 10 + ' 秒'
	const seconds = Math.floor(ms / 1000)
	const minutes = Math.floor(seconds / 60)

	return (
		(minutes ? minutes + '分' : '') +
		(seconds % 60 ? (minutes ? pad(seconds % 60) : seconds % 60) + '秒' : '')
	)
}

// Accept chapter lists, LRC timestamps and explicit time ranges.
const chapterLine =
	/(?:^|[^\d:.,])([（([]?(\d+(?::\d{1,2}){1,2}(?:[.,]\d{1,3})?)(?:\s*(?:-->|[-–—~至])\s*(\d+(?::\d{1,2}){1,2}(?:[.,]\d{1,3})?))?[\]）)]?)(?![\d:.,])/

export function parseTimeline(text: string, durationMs: number) {
	const points = text.split(/\r?\n/).flatMap((raw, index) => {
		const line = raw.trim().replaceAll('：', ':')

		if (!line) return []
		const match = chapterLine.exec(line)

		const error = new Error(
			'第 ' + (index + 1) + ' 行时间格式错误或超出原曲范围',
		)

		if (!match || /^-\d+:/.test(line)) throw error
		const [, token, start, end] = match

		const title = line
			.replace(token, '')
			.trim()
			.replace(/^[-–—|]\s*|\s*[-–—|]$/g, '')

		const startMs = parseTimestamp(start)
		const endMs = end ? parseTimestamp(end) : undefined

		if (
			!(startMs >= 0 && startMs < durationMs) ||
			(endMs !== undefined && !(endMs > startMs && endMs <= durationMs))
		)
			throw error

		return [{ startMs, endMs, title: title.trim(), line: index + 1 }]
	})

	if (!points.length) throw new Error('请先粘贴时间轴')
	points.sort((a, b) => a.startMs - b.startMs)

	return points.map(({ startMs, endMs, title, line }, index) => {
		const next = points[index + 1]?.startMs ?? durationMs

		if (
			endMs === undefined &&
			(next === startMs || points[index - 1]?.startMs === startMs)
		) {
			throw new Error(
				'第 ' + line + ' 行起点重复，请为同起点的曲目都填写结束时间',
			)
		}

		return { startMs, endMs: endMs ?? next, title }
	})
}

// Sort a copy because independent edits preserve the user's playlist order.
export function findOverlaps(pieces: SegmentRange[], duration: number) {
	const sorted = pieces
		.map(({ startMs, endMs }, index) => ({ startMs, endMs, index }))
		.sort((a, b) => a.startMs - b.startMs)

	const indices = new Set<number>()
	const spans: SegmentRange[] = []
	const gaps: SegmentRange[] = []
	let longest = sorted[0]

	if (longest?.startMs > 0) gaps.push({ startMs: 0, endMs: longest.startMs })

	for (let i = 1; i < sorted.length; i++) {
		const current = sorted[i]

		if (current.startMs > longest.endMs)
			gaps.push({ startMs: longest.endMs, endMs: current.startMs })

		if (current.startMs < longest.endMs) {
			indices.add(longest.index)
			indices.add(current.index)
			const endMs = Math.min(longest.endMs, current.endMs)
			const last = spans.at(-1)

			if (last && last.endMs >= current.startMs)
				last.endMs = Math.max(last.endMs, endMs)
			else spans.push({ startMs: current.startMs, endMs })
		}

		if (current.endMs > longest.endMs) longest = current
	}

	if (longest?.endMs < duration)
		gaps.push({ startMs: longest.endMs, endMs: duration })

	return { indices, spans, gaps }
}

export function overlapDescription(
	pieces: SegmentRange[],
	index: number,
	range: SegmentRange,
) {
	const labels: string[] = []
	let count = 0

	for (const [i, other] of pieces.entries()) {
		if (i === index) continue

		const ms =
			Math.min(range.endMs, other.endMs) -
			Math.max(range.startMs, other.startMs)

		if (!(ms > 0)) continue
		count++

		if (labels.length < 2)
			labels.push('与第 ' + (i + 1) + ' 首重叠 ' + describeDuration(ms))
	}

	return labels.join('，') + (count > 2 ? '，共与 ' + count + ' 首重叠' : '')
}

// Equal endpoints split a piece. A non-empty interval leaves a gap.
export function cutPiece(piece: SegmentRange, startMs: number, endMs: number) {
	if (!(piece.startMs <= startMs && startMs <= endMs && endMs <= piece.endMs))
		return
	const kept: SegmentRange[] = []

	if (startMs > piece.startMs)
		kept.push({ startMs: piece.startMs, endMs: startMs })

	if (endMs < piece.endMs) kept.push({ startMs: endMs, endMs: piece.endMs })

	if (startMs === endMs && kept.length !== 2) return

	return kept
}

export function adjustBoundary<T extends SegmentRange>(
	pieces: T[],
	right: number,
	previousEnd: number,
	nextStart: number,
	duration: number,
) {
	const previous = pieces[right - 1]
	const next = pieces[right]

	if (
		!previous ||
		!next ||
		!(
			previous.startMs < previousEnd &&
			previousEnd <= duration &&
			nextStart >= 0 &&
			nextStart < next.endMs
		)
	)
		return

	if (previous.endMs === previousEnd && next.startMs === nextStart)
		return pieces
	const updated = pieces.slice()
	updated[right - 1] = { ...previous, endMs: previousEnd }
	updated[right] = { ...next, startMs: nextStart }

	return updated
}

// Move shared boundaries together. Preserve gaps introduced by chapter imports.
export function adjustRange<T extends SegmentRange>(
	drafts: T[],
	index: number,
	range: SegmentRange,
	durationMs: number,
	independent = false,
) {
	const current = drafts[index]
	const previous = drafts[index - 1]
	const next = drafts[index + 1]
	const { startMs, endMs } = range

	if (!(startMs >= 0 && startMs < endMs && endMs <= durationMs)) return

	const result = drafts.slice()
	result[index] = { ...current, startMs, endMs }

	if (independent || (startMs === current.startMs && endMs === current.endMs))
		return result

	if (previous && startMs <= previous.startMs) return

	if (next && endMs >= next.endMs) return

	if (
		previous &&
		(previous.endMs === current.startMs || previous.endMs > startMs)
	) {
		result[index - 1] = { ...previous, endMs: startMs }
	}

	if (next && (next.startMs === current.endMs || next.startMs < endMs)) {
		result[index + 1] = { ...next, startMs: endMs }
	}

	return result
}
