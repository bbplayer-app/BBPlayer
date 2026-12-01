import { useRouter } from 'expo-router'
import { useSyncExternalStore } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { useMMKVNumber } from 'react-native-mmkv'
import { IconButton, Text } from 'react-native-paper'
import Animated, { Easing, FadeIn, FadeOut } from 'react-native-reanimated'
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg'

import { useYearListenSummary } from '@/hooks/queries/yearInReview'
import { isYearInReviewOpen } from '@/lib/yearInReview/availability'
import { reviewYear } from '@/lib/yearInReview/stats'
import { mmkv } from '@/utils/mmkv-instance'
import {
	getStartupScreen,
	type StartupScreen,
	subscribeStartupScreen,
} from '@/utils/startup-screen'

import { DEFAULT_PALETTE, formatListenTime } from './palette'

const palette = DEFAULT_PALETTE
const EASE_OUT = Easing.out(Easing.cubic)

/**
 * 开放期内放在启动页顶部的年度报告入口。用户设置的启动页可能是搜索页或音乐库，
 * 两个页面都挂这个组件，只有和当前启动页一致的那个会显示。
 * 点进去看过或者手动关掉后，这一年不再出现；「我的」页的入口一直保留。
 */
export function YearInReviewBanner({ screen }: { screen: StartupScreen }) {
	const router = useRouter()

	const startupScreen = useSyncExternalStore(
		subscribeStartupScreen,
		getStartupScreen,
	)

	const [seenYear, setSeenYear] = useMMKVNumber(
		'year_in_review_banner_seen',
		mmkv,
	)

	const year = reviewYear()

	const eligible =
		isYearInReviewOpen() && startupScreen === screen && seenYear !== year

	const { data } = useYearListenSummary(year, eligible)

	if (!eligible || !data || data.playCount === 0) return null
	const { value, unit } = formatListenTime(data.totalDuration)

	return (
		<Animated.View
			entering={FadeIn.duration(320).easing(EASE_OUT)}
			exiting={FadeOut.duration(180)}
			style={styles.wrapper}
		>
			<Pressable
				testID='year-in-review-banner'
				accessibilityRole='button'
				accessibilityLabel={`${year} 年度听歌报告，这一年听了 ${value} ${unit}`}
				style={styles.card}
				// 报告页打开时会记下已看过，这里不用再写
				onPress={() => router.navigate('/year-in-review')}
			>
				<Svg
					style={StyleSheet.absoluteFill}
					pointerEvents='none'
				>
					<Defs>
						<RadialGradient
							id='year-in-review-banner-glow'
							cx='92%'
							cy='0%'
							r='75%'
						>
							<Stop
								offset='0'
								stopColor={palette.glow.cover}
								stopOpacity={0.85}
							/>
							<Stop
								offset='1'
								stopColor={palette.glow.cover}
								stopOpacity={0}
							/>
						</RadialGradient>
					</Defs>
					<Rect
						width='100%'
						height='100%'
						fill='url(#year-in-review-banner-glow)'
					/>
				</Svg>
				<View style={styles.figure}>
					<Text style={styles.value}>{value}</Text>
					<Text style={styles.unit}>{unit}</Text>
				</View>
				<View style={styles.copy}>
					<Text style={styles.title}>{`${year} 年度听歌报告`}</Text>
					<Text style={styles.subtitle}>看看你这一年都听了什么 →</Text>
				</View>
			</Pressable>
			<IconButton
				testID='year-in-review-banner-close'
				accessibilityLabel='关闭年度报告横幅'
				icon='close'
				size={16}
				iconColor={palette.textDim}
				style={styles.close}
				onPress={() => setSeenYear(year)}
			/>
		</Animated.View>
	)
}

const styles = StyleSheet.create({
	wrapper: { marginBottom: 16 },
	card: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 16,
		minHeight: 88,
		paddingLeft: 20,
		paddingRight: 40,
		paddingVertical: 16,
		borderRadius: 24,
		overflow: 'hidden',
		backgroundColor: palette.background,
	},
	figure: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
	value: {
		color: palette.primary,
		fontSize: 40,
		lineHeight: 44,
		fontWeight: '800',
		fontVariant: ['tabular-nums'],
	},
	unit: { color: palette.primary, fontSize: 15, fontWeight: '600' },
	copy: { flex: 1, gap: 2 },
	title: { color: palette.text, fontSize: 16, fontWeight: '700' },
	subtitle: { color: palette.textDim, fontSize: 13 },
	close: { position: 'absolute', top: 2, right: 2, margin: 0 },
})
