import type { AudioDebugSection } from '@bbplayer/orpheus'
import { useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Divider, Icon, Text, useTheme } from 'react-native-paper'

export function CollapsibleGroup({
	title,
	children,
	defaultExpanded = false,
}: {
	title: string
	children: ReactNode
	defaultExpanded?: boolean
}) {
	const { colors } = useTheme()
	const [expanded, setExpanded] = useState(defaultExpanded)

	return (
		<View style={[styles.group, { backgroundColor: colors.elevation.level1 }]}>
			<Pressable
				onPress={() => setExpanded((value) => !value)}
				style={styles.summary}
				android_ripple={{ color: colors.surfaceVariant }}
				accessibilityRole='button'
				accessibilityState={{ expanded }}
				accessibilityLabel={title}
			>
				<Text variant='titleSmall'>{title}</Text>
				<Icon
					source={expanded ? 'chevron-up' : 'chevron-down'}
					size={22}
					color={colors.onSurfaceVariant}
				/>
			</Pressable>
			{expanded ? <View style={styles.content}>{children}</View> : null}
		</View>
	)
}

/** 原始键值，和以前的音频调试页内容一致，方便对照与反馈问题 */
export default function DetailGroups({
	sections,
}: {
	sections: AudioDebugSection[]
}) {
	const { colors } = useTheme()

	return (
		<View style={styles.list}>
			{sections.map((section) => (
				<CollapsibleGroup
					key={section.title}
					title={section.title}
				>
					{section.items.map((item, index) => (
						<View key={item.label}>
							{index > 0 ? <Divider /> : null}
							<View style={styles.row}>
								<Text
									variant='bodySmall'
									style={[styles.label, { color: colors.onSurfaceVariant }]}
								>
									{item.label}
								</Text>
								<Text
									variant='bodySmall'
									selectable
									style={styles.value}
								>
									{item.value}
								</Text>
							</View>
						</View>
					))}
				</CollapsibleGroup>
			))}
		</View>
	)
}

const styles = StyleSheet.create({
	list: {
		gap: 8,
	},
	group: {
		borderRadius: 16,
		overflow: 'hidden',
	},
	summary: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: 16,
		minHeight: 52,
	},
	content: {
		paddingHorizontal: 16,
		paddingBottom: 8,
	},
	row: {
		flexDirection: 'row',
		alignItems: 'flex-start',
		paddingVertical: 9,
		gap: 16,
	},
	label: {
		flex: 2,
	},
	value: {
		flex: 3,
		textAlign: 'right',
		fontVariant: ['tabular-nums'],
	},
})
