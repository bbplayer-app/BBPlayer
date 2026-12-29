export const MAX_ZOOM = 32

export function clamp(value: number, min: number, max: number) {
	'worklet'

	return Math.max(min, Math.min(value, max))
}
