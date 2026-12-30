// oxlint-disable-next-line import/no-unassigned-import
import 'dayjs/locale/zh-cn'

import { WeeklyHeatMap } from '@bbplayer/heatmap'
import Color from 'color'
import dayjs from 'dayjs'
import { count, eq, sql } from 'drizzle-orm'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback } from 'react'
import { StyleSheet, View } from 'react-native'
import { Touchable } from 'react-native-gesture-handler'
import { Icon, Text, useTheme } from 'react-native-paper'

import Button from '@/components/common/Button'
import { usePlayHistoryHeatmap } from '@/hooks/queries/playHistory'
import db from '@/lib/db/db'
import { playHistory, tracks } from '@/lib/db/schema'
import { useLiveQuery } from '@/lib/db/useLiveQuery'

// 与「全部统计」一致：完整播放次数 × 曲目时长，不把部分播放算入摘要。
const listeningSummaryQuery = db
	.select({
		playCount: count(),
		duration: sql<number>`coalesce(sum(${tracks.duration}), 0)`.mapWith(Number),
	})
	.from(playHistory)
	.innerJoin(tracks, eq(playHistory.trackId, tracks.id))
	.where(eq(playHistory.completed, true))

function HeaderLink({
	testID,
	label,
	textColor,
	onPress,
}: {
	testID: string
	label: string
	textColor: string
	onPress: () => void
}) {
	return (
		<Touchable
			testID={testID}
			accessibilityRole='button'
			onPress={onPress}
			style={styles.statisticsLink}
		>
			<Text
				variant='bodyMedium'
				style={{ color: textColor }}
			>
				{label}
			</Text>
			<Icon
				source='chevron-right'
				size={20}
				color={textColor}
			/>
		</Touchable>
	)
}

export default function ListeningRecordSection({
	compact = false,
}: {
	compact?: boolean
}) {
	const theme = useTheme()
	const { colors } = theme
	const router = useRouter()

	const { data: summary, error: summaryError } = useLiveQuery(
		playHistory,
		listeningSummaryQuery,
	)

	const { data, isPending, isError, refetch } = usePlayHistoryHeatmap()
	useFocusEffect(
		useCallback(() => {
			void refetch()
		}, [refetch]),
	)

	const hours =
		summaryError || !summary[0]
			? '—'
			: (Math.max(0, summary[0].duration) / 3600).toLocaleString('zh-CN', {
					maximumFractionDigits: 1,
				})

	const plays =
		summaryError || !summary[0]
			? '—'
			: summary[0].playCount.toLocaleString('zh-CN')

	return (
		<View style={[styles.section, compact && { paddingVertical: 8, gap: 8 }]}>
			<View style={styles.header}>
				<Text
					variant='titleMedium'
					style={styles.bold}
				>
					听歌记录
				</Text>
				<View style={styles.headerLinks}>
					<HeaderLink
						testID='listening-record-history'
						label='播放历史'
						textColor={colors.onSurfaceVariant}
						onPress={() => router.navigate('/history/log')}
					/>
					<HeaderLink
						testID='listening-record-overall'
						label='全部统计'
						textColor={colors.onSurfaceVariant}
						onPress={() => router.navigate('/history/overall')}
					/>
				</View>
			</View>
			<View style={styles.metrics}>
				{[
					{ icon: 'headphones', value: hours, unit: '小时', label: '累计听歌' },
					{ icon: 'play-outline', value: plays, unit: '次', label: '完整播放' },
				].map((metric) => (
					<View
						key={metric.label}
						style={[styles.metric, compact && { paddingVertical: 4 }]}
					>
						<Icon
							source={metric.icon}
							size={24}
							color={colors.primary}
						/>
						<View style={styles.metricText}>
							<View style={styles.metricValue}>
								<Text
									variant='titleLarge'
									style={[styles.bold, styles.metricNumber]}
									numberOfLines={1}
									adjustsFontSizeToFit
								>
									{metric.value}
								</Text>
								<Text variant='bodySmall'>{metric.unit}</Text>
							</View>
							<Text
								variant='bodySmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{metric.label}
							</Text>
						</View>
					</View>
				))}
			</View>
			{summaryError && (
				<Text
					variant='bodySmall'
					style={{ color: colors.error }}
				>
					听歌摘要加载失败
				</Text>
			)}
			{isError ? (
				<Button
					testID='listening-record-retry'
					onPress={() => void refetch()}
				>
					听歌记录加载失败，重试
				</Button>
			) : isPending ? (
				<View
					style={[
						styles.heatmapPlaceholder,
						{ backgroundColor: colors.surfaceVariant },
					]}
					accessibilityLabel='正在加载听歌记录'
				/>
			) : (
				<WeeklyHeatMap
					data={data ?? {}}
					cellSize={16}
					cellGap={4}
					cellRadius={4}
					initialScrollEnd
					locale='zh-cn'
					weekStartsOn={1}
					scheme={theme.dark ? 'dark' : 'light'}
					onCellPress={({ date }) =>
						router.navigate(`/history/${dayjs(date).format('YYYY-MM-DD')}`)
					}
					cellColor={{
						1: Color(colors.primary).alpha(0.2).rgb().string(),
						2: Color(colors.primary).alpha(0.4).rgb().string(),
						3: Color(colors.primary).alpha(0.6).rgb().string(),
						4: colors.primary,
					}}
					cellDefaultColor={colors.surfaceVariant}
					headerTextColor={colors.onSurfaceVariant}
					sidebarTextColor={colors.onSurfaceVariant}
				/>
			)}
			<Text
				variant='bodySmall'
				style={[styles.hint, { color: colors.onSurfaceVariant }]}
			>
				时长仅统计完整播放 · 点击日期查看历史
			</Text>
		</View>
	)
}

const styles = StyleSheet.create({
	section: { paddingVertical: 16, gap: 16 },
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		gap: 8,
		flexWrap: 'wrap',
	},
	headerLinks: { flexDirection: 'row', alignItems: 'center', gap: 4 },
	bold: { fontWeight: 'bold' },
	statisticsLink: { flexDirection: 'row', alignItems: 'center', minHeight: 40 },
	metrics: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
	metric: {
		flex: 1,
		minWidth: 130,
		paddingVertical: 8,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
	},
	metricText: { flex: 1, gap: 4 },
	metricValue: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
	metricNumber: { flexShrink: 1 },
	heatmapPlaceholder: { height: 160, borderRadius: 8 },
	hint: { textAlign: 'center' },
})
