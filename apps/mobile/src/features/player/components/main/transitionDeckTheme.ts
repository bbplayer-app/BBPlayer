import type { ColorInfo, ExtractedPalette } from '@bbplayer/image-theme-colors'
import Color from 'color'

export interface TransitionDeckColors {
	background: string
	lane: string
	laneBorder: string
	wave: string
	outgoing: string
	incoming: string
	accent: string
	text: string
	muted: string
	divider: string
	control: string
	playhead: string
}

const clamp = (value: number, min: number, max: number) =>
	Math.min(Math.max(value, min), max)

/** 过渡面板的混音台配色，深浅色主题下都保持同一块深色面板 */
export const DECK_COLORS: TransitionDeckColors = {
	background: '#161616',
	lane: '#212121',
	laneBorder: 'rgba(255, 255, 255, 0.05)',
	wave: '#D8D4CC',
	outgoing: '#F3A6C8',
	incoming: '#86D6F2',
	accent: '#EFE08A',
	text: '#F7F4EF',
	muted: '#9B9892',
	divider: 'rgba(255, 255, 255, 0.08)',
	control: '#1C1C1C',
	playhead: '#0A0A0A',
}

function pickSeedSwatch(
	palette: ExtractedPalette | null | undefined,
): ColorInfo | null {
	const candidates = [
		palette?.vibrant,
		palette?.lightVibrant,
		palette?.dominant,
		palette?.muted,
		palette?.lightMuted,
	]

	return (
		candidates.find((swatch) => {
			if (!swatch) return false
			const color = Color(swatch.hex)

			return color.saturationv() >= 18 && color.value() >= 30
		}) ?? null
	)
}

/**
 * 用封面主色派生面板配色：背景只取一点色相，曲线用同一色相拉开明度和饱和度，
 * 两条轨道之间再错开 55° 保证可区分。
 */
export function getTransitionDeckColors(
	palette: ExtractedPalette | null | undefined,
): TransitionDeckColors {
	const swatch = pickSeedSwatch(palette)

	if (!swatch) return DECK_COLORS

	const seed = Color(swatch.hex)
	const hue = Number.isFinite(seed.hue()) ? seed.hue() : 0
	const saturation = clamp(seed.saturationv(), 40, 72)

	return {
		background: Color.hsv(hue, 18, 11).hex(),
		lane: Color.hsv(hue, 16, 15).hex(),
		laneBorder: 'rgba(255, 255, 255, 0.05)',
		wave: Color.hsv(hue, 8, 78).hex(),
		outgoing: Color.hsv(hue, saturation, 92).hex(),
		incoming: Color.hsv((hue + 55) % 360, clamp(saturation, 45, 80), 88).hex(),
		accent: Color.hsv((hue + 150) % 360, 55, 90).hex(),
		text: DECK_COLORS.text,
		muted: Color.hsv(hue, 10, 62).hex(),
		divider: DECK_COLORS.divider,
		control: Color.hsv(hue, 15, 13).hex(),
		playhead: DECK_COLORS.playhead,
	}
}
