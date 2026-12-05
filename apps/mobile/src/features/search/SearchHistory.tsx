import { ScrollView, StyleSheet, View } from 'react-native'
import { Chip, IconButton, Text, useTheme } from 'react-native-paper'

import type { SearchHistoryItem } from './useSearchHistory'

export type { SearchHistoryItem } from './useSearchHistory'

interface SearchHistoryProps {
	searchHistory?: SearchHistoryItem[]
	onHistoryPress: (query: string) => void
	onClearHistory: () => void
	onRemoveHistoryItem: (id: string) => void
	onDismiss: () => void
	panelVisible: boolean
}

export default function SearchHistory({
	searchHistory,
	onHistoryPress,
	onClearHistory,
	onRemoveHistoryItem,
	onDismiss,
	panelVisible,
}: SearchHistoryProps) {
	const { colors } = useTheme()

	return (
		<ScrollView
			style={styles.historySection}
			pointerEvents={panelVisible ? 'none' : 'auto'}
			onTouchStart={onDismiss}
			keyboardShouldPersistTaps='handled'
		>
			<View style={styles.historyHeader}>
				<Text
					variant='titleMedium'
					style={styles.historyTitle}
				>
					最近搜索
				</Text>
				{searchHistory && searchHistory.length > 0 && onClearHistory && (
					<IconButton
						testID='search-history-clear'
						icon='trash-can-outline'
						accessibilityLabel='清空搜索历史'
						size={20}
						onPress={onClearHistory}
					/>
				)}
			</View>
			<View
				style={styles.historyChipsContainer}
				// 点击历史词只回填到搜索框，不要触发 ScrollView 的
				// onTouchStart 收起面板，否则会被立刻 blur 掉。
				onTouchStart={(event) => event.stopPropagation()}
			>
				{searchHistory && searchHistory.length > 0 ? (
					searchHistory.map((item) => (
						<Chip
							testID='search-history-item'
							key={item.id}
							onPress={() => {
								onHistoryPress(item.text)
							}}
							onLongPress={() => onRemoveHistoryItem?.(item.id)}
							accessibilityHint='填入搜索框后可继续修改'
							style={styles.chip}
							mode='outlined'
						>
							{item.text}
						</Chip>
					))
				) : (
					<Text
						style={[styles.noHistoryText, { color: colors.onSurfaceVariant }]}
					>
						暂无搜索历史
					</Text>
				)}
			</View>
		</ScrollView>
	)
}

const styles = StyleSheet.create({
	historySection: {
		flex: 1,
		paddingTop: 8,
	},
	historyHeader: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		marginBottom: 8,
	},
	historyTitle: {
		fontWeight: 'bold',
	},
	historyChipsContainer: {
		flexDirection: 'row',
		flexWrap: 'wrap',
	},
	chip: {
		marginRight: 8,
		marginBottom: 8,
	},
	noHistoryText: { paddingVertical: 16, textAlign: 'center' },
})
