import { TvFocusScope } from '@bbplayer/native'
import type { TrueSheet } from '@lodev09/react-native-true-sheet'
import { TrueSheet as TrueSheetComponent } from '@lodev09/react-native-true-sheet'
import { and, eq, inArray } from 'drizzle-orm'
import { forwardRef, useRef, useState } from 'react'
import type { ScrollViewInstance } from 'react-native'
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { Icon, Text, useTheme } from 'react-native-paper'

import Button from '@/components/common/Button'
import db from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { useLiveQuery } from '@/lib/db/useLiveQuery'
import { playlistSyncWorker } from '@/lib/workers/PlaylistSyncWorker'
import { toastAndLogError } from '@/utils/error-handling'
import { formatRelativeTime } from '@/utils/time'
import toast from '@/utils/toast'

const SCOPE = 'SyncFailuresSheet'

const OPERATION_INFO = {
	add_tracks: { label: '添加曲目', icon: 'plus-circle-outline' },
	remove_tracks: { label: '删除曲目', icon: 'minus-circle-outline' },
	reorder_track: { label: '重新排序', icon: 'swap-vertical' },
	update_metadata: { label: '更新元数据', icon: 'pencil-outline' },
}

// DEV ONLY: 假数据，用于直接预览 Sheet 样式，不写数据库
const createMockRow = (
	id: number,
	operation: keyof typeof OPERATION_INFO,
	payload: object,
	timeOffset: number,
): typeof schema.playlistSyncQueue.$inferSelect => ({
	id,
	playlistId: 1,
	operation,
	payload,
	status: 'failed',
	operationAt: new Date(Date.now() - timeOffset),
	createdAt: new Date(Date.now() - timeOffset),
})

const DEV_MOCK_ROWS: (typeof schema.playlistSyncQueue.$inferSelect)[] = __DEV__
	? [
			createMockRow(1, 'add_tracks', { trackIds: [1, 2, 3] }, 3600000),
			createMockRow(2, 'remove_tracks', { removedTrackIds: [4, 5] }, 1800000),
			createMockRow(3, 'update_metadata', { title: '测试歌单' }, 300000),
			createMockRow(4, 'update_metadata', { title: '测试歌单' }, 300000),
			createMockRow(5, 'update_metadata', { title: '测试歌单' }, 300000),
			createMockRow(6, 'update_metadata', { title: '测试歌单' }, 300000),
		]
	: []

interface Props {
	playlistId?: number
	/** DEV ONLY: 传入 true 直接展示 mock 数据，不读 DB */
	useMockData?: boolean
}

export const SyncFailuresSheet = forwardRef<TrueSheet, Props>(
	function SyncFailuresSheet({ playlistId, useMockData = false }, ref) {
		const { colors } = useTheme()
		const scrollViewRef = useRef<ScrollViewInstance>(null)
		const [loading, setLoading] = useState(false)

		const { data: dbRows } = useLiveQuery(
			schema.playlistSyncQueue,
			db
				.select()
				.from(schema.playlistSyncQueue)
				.where(
					playlistId != null
						? and(
								eq(schema.playlistSyncQueue.playlistId, playlistId),
								eq(schema.playlistSyncQueue.status, 'failed'),
							)
						: eq(schema.playlistSyncQueue.status, 'failed'),
				),
			[playlistId],
		)

		const rows = __DEV__ && useMockData ? DEV_MOCK_ROWS : dbRows

		const handleRetry = async () => {
			if (!rows.length) {
				if (ref && 'current' in ref && ref.current) {
					void ref.current.dismiss()
				}

				return
			}

			setLoading(true)
			let success = false

			try {
				await db
					.update(schema.playlistSyncQueue)
					.set({ status: 'pending' })
					.where(
						inArray(
							schema.playlistSyncQueue.id,
							rows.map((r) => r.id),
						),
					)
				playlistSyncWorker.triggerSync()
				toast.success('已重新加入同步队列')
				success = true
			} catch (error) {
				toastAndLogError('重试同步失败', error, SCOPE)
			}

			setLoading(false)

			if (success) {
				if (ref && 'current' in ref && ref.current) {
					void ref.current.dismiss()
				}
			}
		}

		const getOperationInfo = (op: keyof typeof OPERATION_INFO) =>
			OPERATION_INFO[op] ?? { label: op, icon: 'help-circle-outline' }

		return (
			<TrueSheetComponent
				ref={ref}
				detents={['auto']}
				cornerRadius={24}
				backgroundColor={colors.elevation.level1}
				style={{ flex: 1 }}
				scrollableRef={scrollViewRef}
			>
				<TvFocusScope style={{ flex: 1 }}>
					<GestureHandlerRootView style={{ flex: 1 }}>
						<View style={styles.container}>
							<Text
								variant='titleLarge'
								style={styles.title}
							>
								同步失败记录
							</Text>

							{loading ? (
								<View style={styles.center}>
									<ActivityIndicator size='large' />
								</View>
							) : rows.length === 0 ? (
								<View style={styles.center}>
									<Text style={{ color: colors.onSurfaceVariant }}>
										暂无失败记录
									</Text>
								</View>
							) : (
								<ScrollView
									ref={scrollViewRef}
									style={styles.listContent}
									nestedScrollEnabled
								>
									{rows.map((row) => {
										const info = getOperationInfo(row.operation)

										return (
											<View
												key={row.id}
												style={styles.row}
											>
												<View
													style={[
														styles.iconContainer,
														{ backgroundColor: colors.elevation.level3 },
													]}
												>
													<Icon
														source={info.icon}
														size={24}
														color={colors.onSurface}
													/>
												</View>
												<View style={styles.rowInfo}>
													<Text variant='bodyLarge'>{info.label}</Text>
													<Text
														variant='bodySmall'
														style={{ color: colors.onSurfaceVariant }}
													>
														{formatRelativeTime(row.operationAt)}
													</Text>
												</View>
											</View>
										)
									})}
								</ScrollView>
							)}

							<View style={styles.actions}>
								<Button
									testID='sync-failures-retry-all'
									mode='contained'
									onPress={handleRetry}
									loading={loading}
									disabled={loading || rows.length === 0}
									style={styles.retryButton}
								>
									全部重试
								</Button>
							</View>
						</View>
					</GestureHandlerRootView>
				</TvFocusScope>
			</TrueSheetComponent>
		)
	},
)

const styles = StyleSheet.create({
	container: {
		flex: 1,
		paddingTop: 16,
		paddingHorizontal: 16,
	},
	title: {
		fontWeight: 'bold',
		marginBottom: 16,
		textAlign: 'center',
		marginTop: 16,
	},
	center: {
		paddingVertical: 40,
		alignItems: 'center',
		justifyContent: 'center',
	},
	listContent: {
		flex: 1,
	},
	row: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingVertical: 12,
		borderBottomWidth: StyleSheet.hairlineWidth,
		borderBottomColor: 'rgba(150, 150, 150, 0.2)',
	},
	iconContainer: {
		width: 40,
		height: 40,
		borderRadius: 20,
		alignItems: 'center',
		justifyContent: 'center',
		marginRight: 12,
	},
	rowInfo: {
		flex: 1,
		gap: 2,
	},
	actions: {
		marginTop: 24,
		flexDirection: 'row',
		justifyContent: 'center',
	},
	retryButton: {
		width: '100%',
	},
})
