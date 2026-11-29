import { StyleSheet, View } from 'react-native'
import { Icon, Text, useTheme } from 'react-native-paper'

import type { ChainNode } from '@/lib/player/playbackStatus'

import { TONE_BADGE, toneColors } from './tone'

const ICON_BOX = 40

/**
 * 来源 → 解码 → 处理 → 输出 → 设备，竖排成一条路径。
 * 每一环按它对声音做了什么着色，出问题的那一环一眼能看到。
 */
export default function SignalChain({ nodes }: { nodes: ChainNode[] }) {
	const theme = useTheme()
	const { colors } = theme

	return (
		<View style={[styles.card, { backgroundColor: colors.elevation.level1 }]}>
			{nodes.map((node, index) => {
				const tone = toneColors(theme, node.tone)
				const badge = TONE_BADGE[node.tone]
				const isLast = index === nodes.length - 1

				return (
					<View
						key={node.key}
						style={styles.node}
						accessible
						accessibilityLabel={[
							node.name,
							node.main,
							...node.sub,
							badge ?? '',
						].join('，')}
					>
						<View style={styles.rail}>
							<View
								style={[
									styles.iconBox,
									{
										backgroundColor:
											node.tone === 'ok'
												? colors.secondaryContainer
												: tone.container,
									},
								]}
							>
								<Icon
									source={node.icon}
									size={20}
									color={
										node.tone === 'ok' ? colors.onSecondaryContainer : tone.fg
									}
								/>
							</View>
							{isLast ? null : (
								<View
									style={[
										styles.connector,
										{ backgroundColor: colors.outlineVariant },
									]}
								/>
							)}
						</View>

						<View style={[styles.body, !isLast && styles.bodySpacing]}>
							<View style={styles.nameRow}>
								<Text
									variant='labelMedium'
									style={{ color: colors.onSurfaceVariant }}
								>
									{node.name}
								</Text>
								{badge ? (
									<Text
										variant='labelMedium'
										style={{ color: tone.fg }}
									>
										{badge}
									</Text>
								) : null}
							</View>
							<Text
								variant='titleMedium'
								style={styles.main}
								selectable
							>
								{node.main}
							</Text>
							{node.sub.length > 0 ? (
								<Text
									variant='bodySmall'
									style={[styles.sub, { color: colors.onSurfaceVariant }]}
								>
									{node.sub.join(' · ')}
								</Text>
							) : null}
						</View>
					</View>
				)
			})}
		</View>
	)
}

const styles = StyleSheet.create({
	card: {
		borderRadius: 24,
		paddingHorizontal: 16,
		paddingVertical: 18,
	},
	node: {
		flexDirection: 'row',
		gap: 14,
	},
	rail: {
		width: ICON_BOX,
		alignItems: 'center',
	},
	iconBox: {
		width: ICON_BOX,
		height: ICON_BOX,
		borderRadius: 12,
		alignItems: 'center',
		justifyContent: 'center',
	},
	connector: {
		flex: 1,
		width: 2,
		marginVertical: 4,
		borderRadius: 1,
	},
	body: {
		flex: 1,
		minWidth: 0,
	},
	bodySpacing: {
		paddingBottom: 18,
	},
	nameRow: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		alignItems: 'center',
	},
	main: {
		marginTop: 2,
		fontVariant: ['tabular-nums'],
	},
	sub: {
		marginTop: 2,
		fontVariant: ['tabular-nums'],
	},
})
