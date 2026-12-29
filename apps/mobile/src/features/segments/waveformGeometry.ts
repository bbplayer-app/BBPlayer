export const HEIGHT = 112

export const MAX_ZOOM = 32

export function clamp(value: number, min: number, max: number) {
	'worklet'

	return Math.max(min, Math.min(value, max))
}

// Aggregate the original peaks for each visible bar, including short transients.
export function waveformPath(
	peaks: number[],
	maximum: number,
	width: number,
	offset: number,
	zoom: number,
) {
	const bars = Math.max(1, Math.floor(width / 3))

	const step = peaks.length / zoom / bars
	const first = offset * peaks.length
	let path = ''

	for (let i = 0; i < bars; i++) {
		const end = Math.min(peaks.length, Math.ceil(first + (i + 1) * step))
		let peak = 0

		for (let j = Math.floor(first + i * step); j < end; j++) {
			peak = Math.max(peak, peaks[j])
		}

		const half = Math.max(0.5, Math.min(1, peak / maximum) * (HEIGHT / 2 - 8))
		path += `M${((i + 0.5) * width) / bars} ${HEIGHT / 2 - half}v${2 * half}`
	}

	return path
}

// Dragging can snap to a nearby quiet bin. Typed bounds always stay exact.
export function snapBoundary(
	ms: number,
	peaks: number[] | undefined,
	duration: number,
	radius: number,
) {
	'worklet'

	if (!peaks?.length || ms <= 0 || ms >= duration) return ms
	const bin = duration / peaks.length
	const first = Math.max(0, Math.ceil((ms - radius) / bin - 0.5))
	const last = Math.min(peaks.length - 1, Math.floor((ms + radius) / bin - 0.5))
	let best = ms
	let distance = radius

	for (let i = first; i <= last; i++) {
		const center = (i + 0.5) * bin
		const delta = Math.abs(center - ms)

		if (peaks[i] <= 0.008 && delta < distance) {
			best = Math.round(center)
			distance = delta
		}
	}

	return best
}
