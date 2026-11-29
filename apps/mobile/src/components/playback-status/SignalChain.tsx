import { StyleSheet, View } from 'react-native'
import { Icon, Text, TouchableRipple, useTheme } from 'react-native-paper'

import type { ChainItem, ChainNode } from '@/lib/player/playbackStatus'

import { TONE_BADGE, toneColors } from './tone'

const ICON_BOX = 40

/**
 * 来源 → 解码 → 处理 → 输出 → 设备，竖排成一条路径。
 * 每一环按它对声音做了什么着色，出问题的那一环一眼能看到。
 * 处理环节的分项（响度均衡、均衡器、倍速）各占一行，点击交给 onItemPress。
 */
export default function SignalChain({
	nodes,
	onItemPress,
}: {
	nodes: ChainNode[]
	onItemPress?: (item: ChainItem) => void
}) {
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
						// 有分项时每一行要能单独点击，不能把整环合成一个无障碍元素
						accessible={!node.items}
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
							{node.items ? (
								<View style={styles.items}>
									{node.items.map((item) => (
										<ChainItemRow
											key={item.key}
											item={item}
											activeColor={tone.fg}
											onPress={onItemPress}
										/>
									))}
								</View>
							) : (
								<Text
									variant='titleMedium'
									style={styles.main}
									selectable
								>
									{node.main}
								</Text>
							)}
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

function ChainItemRow({
	item,
	activeColor,
	onPress,
}: {
	item: ChainItem
	activeColor: string
	onPress?: (item: ChainItem) => void
}) {
	const { colors } = useTheme()

	return (
		<TouchableRipple
			style={styles.item}
			borderless
			onPress={onPress ? () => onPress(item) : undefined}
			accessibilityRole='button'
			accessibilityLabel={`${item.label}，${item.value}`}
			accessibilityHint={`打开${item.label}设置`}
		>
			<View style={styles.itemContent}>
				<Text
					variant='bodyLarge'
					style={styles.itemLabel}
				>
					{item.label}
				</Text>
				<Text
					variant='bodyMedium'
					numberOfLines={1}
					style={[
						styles.itemValue,
						{ color: item.active ? activeColor : colors.onSurfaceVariant },
					]}
				>
					{item.value}
				</Text>
				<Icon
					source='chevron-right'
					size={20}
					color={colors.onSurfaceVariant}
				/>
			</View>
		</TouchableRipple>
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
	items: {
		marginTop: 4,
		// 让点击区域向右伸到卡片边缘附近，文字仍和其他环节左对齐
		marginLeft: -8,
	},
	item: {
		borderRadius: 12,
	},
	itemContent: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
		minHeight: 44,
		paddingLeft: 8,
		paddingRight: 4,
	},
	itemLabel: {
		flexShrink: 0,
	},
	itemValue: {
		flex: 1,
		textAlign: 'right',
		fontVariant: ['tabular-nums'],
	},
	sub: {
		marginTop: 2,
		fontVariant: ['tabular-nums'],
	},
})
