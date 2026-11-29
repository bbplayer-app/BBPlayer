import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import Svg, { Polygon, Polyline } from 'react-native-svg'

import { formatBitrate } from '@/lib/player/playbackStatus'

import { toneColors } from './tone'

/** 缓冲领先量表的满格，ExoPlayer 默认最多缓冲 50s 左右 */
const BUFFER_GAUGE_MAX_MS = 60_000
const LOW_BUFFER_MS = 5000
const SPARK_HEIGHT = 28

function Tile({
	label,
	value,
	valueColor,
	children,
	accessibilityLabel,
}: {
	label: string
	value: string
	valueColor?: string
	children?: ReactNode
	accessibilityLabel: string
}) {
	const { colors } = useTheme()

	return (
		<View
			style={[styles.tile, { backgroundColor: colors.elevation.level1 }]}
			accessible
			accessibilityLabel={accessibilityLabel}
		>
			<Text
				variant='labelMedium'
				style={{ color: colors.onSurfaceVariant }}
				numberOfLines={1}
			>
				{label}
			</Text>
			<Text
				variant='titleMedium'
				style={[styles.value, valueColor ? { color: valueColor } : null]}
				numberOfLines={1}
				adjustsFontSizeToFit
			>
				{value}
			</Text>
			<View style={styles.extra}>{children}</View>
		</View>
	)
}

function Sparkline({ points, color }: { points: number[]; color: string }) {
	if (points.length < 2) return null

	const max = Math.max(...points)
	const min = Math.min(...points)
	const range = max - min || 1

	const coords = points
		.map((value, index) => {
			const x = (index / (points.length - 1)) * 100
			const y = SPARK_HEIGHT - 2 - ((value - min) / range) * (SPARK_HEIGHT - 4)

			return `${x.toFixed(2)},${y.toFixed(2)}`
		})
		.join(' ')

	return (
		<Svg
			width='100%'
			height={SPARK_HEIGHT}
			viewBox={`0 0 100 ${SPARK_HEIGHT}`}
			preserveAspectRatio='none'
		>
			<Polygon
				points={`0,${SPARK_HEIGHT} ${coords} 100,${SPARK_HEIGHT}`}
				fill={color}
				fillOpacity={0.14}
			/>
			<Polyline
				points={coords}
				fill='none'
				stroke={color}
				strokeWidth={2}
				strokeLinejoin='round'
				vectorEffect='non-scaling-stroke'
			/>
		</Svg>
	)
}

export default function HealthTiles({
	bufferedAheadMs,
	isFullyCached,
	bandwidthHistory,
	bandwidthBps,
	underruns,
	errors,
}: {
	bufferedAheadMs: number | null
	isFullyCached: boolean
	bandwidthHistory: number[]
	bandwidthBps: number | null
	underruns: number
	errors: number
}) {
	const theme = useTheme()
	const { colors } = theme
	const errColor = toneColors(theme, 'err').fg

	const bufferLow =
		!isFullyCached &&
		bufferedAheadMs !== null &&
		bufferedAheadMs < LOW_BUFFER_MS

	const bufferRatio = isFullyCached
		? 1
		: Math.min(1, (bufferedAheadMs ?? 0) / BUFFER_GAUGE_MAX_MS)

	const bufferText = isFullyCached
		? '全部'
		: bufferedAheadMs === null
			? '—'
			: `${(bufferedAheadMs / 1000).toFixed(1)}s`

	const problemCount = underruns + errors

	return (
		<View style={styles.row}>
			<Tile
				label='缓冲领先'
				value={bufferText}
				valueColor={bufferLow ? errColor : undefined}
				accessibilityLabel={`缓冲领先播放位置 ${bufferText}`}
			>
				<View
					style={[
						styles.meterTrack,
						{ backgroundColor: colors.surfaceVariant },
					]}
				>
					<View
						style={[
							styles.meterFill,
							{
								width: `${bufferRatio * 100}%`,
								backgroundColor: bufferLow ? errColor : colors.primary,
							},
						]}
					/>
				</View>
			</Tile>

			<Tile
				label='带宽估计'
				value={bandwidthBps === null ? '—' : formatBitrate(bandwidthBps)}
				accessibilityLabel={`带宽估计 ${bandwidthBps === null ? '暂无' : formatBitrate(bandwidthBps)}`}
			>
				<Sparkline
					points={bandwidthHistory}
					color={colors.primary}
				/>
			</Tile>

			<Tile
				label='欠载 / 错误'
				value={`${underruns} / ${errors}`}
				valueColor={problemCount > 0 ? errColor : undefined}
				accessibilityLabel={`欠载 ${underruns} 次，错误 ${errors} 次`}
			>
				<Text
					variant='bodySmall'
					style={{
						color: problemCount > 0 ? errColor : colors.onSurfaceVariant,
					}}
				>
					{problemCount > 0 ? '见上方提示' : '一切正常'}
				</Text>
			</Tile>
		</View>
	)
}

const styles = StyleSheet.create({
	row: {
		flexDirection: 'row',
		gap: 8,
	},
	tile: {
		flex: 1,
		minWidth: 0,
		borderRadius: 20,
		padding: 14,
	},
	value: {
		marginTop: 6,
		fontVariant: ['tabular-nums'],
	},
	extra: {
		marginTop: 10,
		height: SPARK_HEIGHT,
		justifyContent: 'flex-end',
	},
	meterTrack: {
		height: 6,
		borderRadius: 3,
		overflow: 'hidden',
		marginBottom: 4,
	},
	meterFill: {
		height: '100%',
		borderRadius: 3,
	},
})
