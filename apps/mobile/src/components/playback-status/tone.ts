import type { MD3Theme } from 'react-native-paper'

import type { StatusTone } from '@/lib/player/playbackStatus'

export interface ToneColors {
	/** 图标、文字等前景色 */
	fg: string
	/** 徽标、提示卡片的底色 */
	container: string
	/** 放在 container 上的文字颜色 */
	onContainer: string
}

// MD3 没有「注意」这一档，取 Material 色板的琥珀色，深浅两套与默认 tonal 关系一致
const WARN_LIGHT: ToneColors = {
	fg: '#8B5000',
	container: '#FFDCBE',
	onContainer: '#2C1600',
}

const WARN_DARK: ToneColors = {
	fg: '#FFB870',
	container: '#6A3C00',
	onContainer: '#FFDCBE',
}

export function toneColors(theme: MD3Theme, tone: StatusTone): ToneColors {
	const { colors } = theme

	switch (tone) {
		case 'err':
			return {
				fg: colors.error,
				container: colors.errorContainer,
				onContainer: colors.onErrorContainer,
			}
		case 'warn':
			return theme.dark ? WARN_DARK : WARN_LIGHT
		case 'dsp':
			return {
				fg: colors.tertiary,
				container: colors.tertiaryContainer,
				onContainer: colors.onTertiaryContainer,
			}
		default:
			return {
				fg: colors.primary,
				container: colors.secondaryContainer,
				onContainer: colors.onSecondaryContainer,
			}
	}
}

export const TONE_BADGE: Record<StatusTone, string | null> = {
	ok: null,
	dsp: '已处理',
	warn: '注意',
	err: '异常',
}
