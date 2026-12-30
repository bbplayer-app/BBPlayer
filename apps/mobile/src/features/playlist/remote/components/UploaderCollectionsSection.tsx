import { useRouter } from 'expo-router'
import { memo } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { Divider, Text, TouchableRipple, useTheme } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import type { BilibiliSpaceCollectionItem } from '@/types/apis/bilibili'

interface UploaderCollection {
	id: number
	type: 'collection' | 'series'
	title: string
	cover: string
	total: number
}

interface UploaderCollectionsSectionProps {
	items: UploaderCollection[]
	total?: number
	isLoading?: boolean
	hasNextPage?: boolean
	isLoadingMore?: boolean
	onLoadMore?: () => void
}

export function mapSpaceCollectionItems(
	pages: BilibiliSpaceCollectionItem[],
): UploaderCollection[] {
	return pages.flatMap((item) => {
		const { meta } = item
		const id = meta.season_id ?? meta.series_id

		if (!id) return []

		return [
			{
				id,
				type: meta.season_id ? 'collection' : 'series',
				title: meta.title ?? meta.name,
				cover: meta.cover,
				total: meta.total,
			},
		]
	})
}

export const UploaderCollectionsSection = memo(
	function UploaderCollectionsSection({
		items,
		total,
		isLoading = false,
		hasNextPage = false,
		isLoadingMore = false,
		onLoadMore,
	}: UploaderCollectionsSectionProps) {
		const router = useRouter()
		const { colors } = useTheme()

		if (!isLoading && items.length === 0 && !hasNextPage) return null

		return (
			<View style={styles.container}>
				<View style={styles.titleRow}>
					<Text
						variant='titleMedium'
						style={styles.title}
					>
						合集和系列
					</Text>
					{!isLoading && (
						<Text style={{ color: colors.onSurfaceVariant }}>
							{total ?? items.length} 个
						</Text>
					)}
				</View>

				{isLoading ? (
					<Text style={{ color: colors.onSurfaceVariant }}>正在加载...</Text>
				) : (
					<ScrollView
						horizontal
						showsHorizontalScrollIndicator={false}
						contentContainerStyle={styles.list}
					>
						{items.map((item) => (
							<View
								key={`${item.type}-${item.id}`}
								style={[
									styles.cardClip,
									{ borderColor: colors.outlineVariant },
								]}
							>
								<TouchableRipple
									testID={`uploader-${item.type}-${item.id}`}
									onPress={() =>
										router.navigate({
											pathname:
												item.type === 'collection'
													? '/playlist/remote/collection/[id]'
													: '/playlist/remote/series/[id]',
											params: { id: String(item.id) },
										})
									}
									style={styles.card}
								>
									<View style={styles.cardContent}>
										<CoverWithPlaceHolder
											id={item.id}
											cover={item.cover}
											title={item.title}
											size={64}
										/>
										<View style={styles.cardText}>
											<Text
												variant='labelMedium'
												style={{ color: colors.primary }}
											>
												{item.type === 'collection' ? '合集' : '系列'}
											</Text>
											<Text
												variant='titleSmall'
												numberOfLines={2}
											>
												{item.title}
											</Text>
											<Text
												variant='bodySmall'
												style={{ color: colors.onSurfaceVariant }}
											>
												{item.total} 个作品
											</Text>
										</View>
									</View>
								</TouchableRipple>
							</View>
						))}
						{hasNextPage && (
							<View
								style={[
									styles.loadMoreClip,
									{ borderColor: colors.outlineVariant },
								]}
							>
								<TouchableRipple
									testID='uploader-collections-load-more'
									onPress={onLoadMore}
									disabled={isLoadingMore || !onLoadMore}
									style={styles.loadMoreCard}
								>
									<View style={styles.loadMoreContent}>
										{isLoadingMore && <ActivityIndicator size='small' />}
										<Text
											variant='labelLarge'
											style={{ color: colors.onSurfaceVariant }}
										>
											{isLoadingMore ? '加载中...' : '加载更多'}
										</Text>
									</View>
								</TouchableRipple>
							</View>
						)}
					</ScrollView>
				)}
				<Divider style={styles.divider} />
			</View>
		)
	},
)

const styles = StyleSheet.create({
	container: {
		paddingTop: 16,
	},
	titleRow: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: 16,
		paddingBottom: 8,
	},
	title: {
		fontWeight: 'bold',
	},
	list: {
		alignItems: 'center',
		gap: 8,
		paddingHorizontal: 16,
		paddingBottom: 16,
	},
	cardClip: {
		width: 220,
		borderWidth: 1,
		borderRadius: 12,
		overflow: 'hidden',
	},
	card: {
		backgroundColor: 'transparent',
		padding: 8,
	},
	cardContent: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
	},
	cardText: {
		flex: 1,
		gap: 2,
	},
	loadMoreClip: {
		borderWidth: 1,
		borderRadius: 12,
		overflow: 'hidden',
	},
	loadMoreCard: {
		minWidth: 96,
		paddingHorizontal: 16,
		paddingVertical: 14,
	},
	loadMoreContent: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'center',
		gap: 6,
	},
	divider: {
		marginTop: 4,
		marginBottom: 8,
		marginHorizontal: 16,
	},
})
