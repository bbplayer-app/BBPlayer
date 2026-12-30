import { memo, useEffect, useRef, useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { Dialog, Text, useTheme } from 'react-native-paper'

import Button from '@/components/common/Button'
import LinearProgressIndicator from '@/components/common/LinearProgressIndicator'
import { useSyncAllFromBilibili } from '@/hooks/mutations/db/playlist'
import { useModalStore } from '@/hooks/stores/useModalStore'
import type {
	BatchSyncProgress,
	BatchSyncStopReason,
	BatchSyncTarget,
} from '@/lib/facades/syncBilibiliPlaylist'
import { isNetworkError } from '@/utils/network'

const STOP_HINTS: Record<BatchSyncStopReason, string | null> = {
	cancelled: null,
	offline: '网络连接失败，恢复后可以再试',
	rate_limited: 'Bilibili 暂时限制了请求，过一会儿再试',
}

const SyncAllFromBilibiliModal = memo(function SyncAllFromBilibiliModal({
	targets,
}: {
	targets: BatchSyncTarget[]
}) {
	const { colors } = useTheme()
	const close = useModalStore((state) => state.close)
	const { mutate: syncAll, data: report, isError } = useSyncAllFromBilibili()
	const [progress, setProgress] = useState<BatchSyncProgress | null>(null)
	const [isStopping, setIsStopping] = useState(false)
	const controllerRef = useRef<AbortController | null>(null)

	useEffect(() => {
		const controller = new AbortController()
		controllerRef.current = controller
		syncAll({ targets, signal: controller.signal, onProgress: setProgress })

		// 窗口关掉以后不再继续同步后面的歌单
		return () => controller.abort()
	}, [syncAll, targets])

	const handleStop = () => {
		controllerRef.current?.abort()
		setIsStopping(true)
	}

	const closeButton = (
		<Button
			testID='sync-all-close'
			onPress={() => close('SyncAllFromBilibili')}
		>
			关闭
		</Button>
	)

	if (isError) {
		return (
			<>
				<Dialog.Title>同步失败</Dialog.Title>
				<Dialog.Content>
					<Text variant='bodyMedium'>同步全部歌单时出错了，请稍后再试</Text>
				</Dialog.Content>
				<Dialog.Actions>{closeButton}</Dialog.Actions>
			</>
		)
	}

	if (report) {
		const { succeeded, failed, skipped, stopReason } = report
		const stopHint = stopReason && STOP_HINTS[stopReason]
		const counts = [`成功 ${succeeded.length} 个`]

		if (failed.length > 0) counts.push(`未成功 ${failed.length} 个`)

		if (skipped.length > 0) counts.push(`还有 ${skipped.length} 个没有同步`)

		return (
			<>
				<Dialog.Title>{stopReason ? '同步已停止' : '同步完成'}</Dialog.Title>
				<Dialog.Content>
					<View style={styles.report}>
						<Text variant='bodyMedium'>{counts.join('，')}</Text>
						{stopHint && (
							<Text
								variant='bodyMedium'
								style={{ color: colors.error }}
							>
								{stopHint}
							</Text>
						)}
						{failed.length > 0 && (
							<ScrollView style={styles.failedList}>
								{failed.map(({ target, error }) => (
									<View
										key={target.id}
										style={styles.failedItem}
									>
										<Text
											variant='bodyMedium'
											numberOfLines={1}
										>
											{target.title}
										</Text>
										<Text
											variant='bodySmall'
											numberOfLines={2}
											style={{ color: colors.onSurfaceVariant }}
										>
											{isNetworkError(error) ? '网络连接失败' : error.message}
										</Text>
									</View>
								))}
							</ScrollView>
						)}
					</View>
				</Dialog.Content>
				<Dialog.Actions>{closeButton}</Dialog.Actions>
			</>
		)
	}

	const total = targets.length
	const index = progress?.index ?? 0

	return (
		<>
			<Dialog.Title>{`正在同步歌单（${index + 1}/${total}）`}</Dialog.Title>
			<Dialog.Content>
				<View style={styles.progress}>
					<Text
						variant='bodyMedium'
						numberOfLines={1}
						style={styles.centered}
					>
						{progress?.target.title ?? '准备中...'}
					</Text>
					<Text
						variant='bodySmall'
						numberOfLines={1}
						style={[styles.centered, { color: colors.onSurfaceVariant }]}
					>
						{isStopping
							? '同步完这个歌单就停下，也可以直接关闭'
							: (progress?.detail?.message ?? '正在同步...')}
					</Text>
					<LinearProgressIndicator
						progress={index / total}
						style={styles.progressBar}
					/>
				</View>
			</Dialog.Content>
			<Dialog.Actions>
				{isStopping ? (
					closeButton
				) : (
					<Button
						testID='sync-all-stop'
						onPress={handleStop}
					>
						停止
					</Button>
				)}
			</Dialog.Actions>
		</>
	)
})

SyncAllFromBilibiliModal.displayName = 'SyncAllFromBilibiliModal'

const styles = StyleSheet.create({
	report: {
		gap: 12,
	},
	failedList: {
		maxHeight: 200,
	},
	failedItem: {
		gap: 2,
		paddingVertical: 6,
	},
	progress: {
		gap: 12,
		paddingVertical: 10,
	},
	centered: {
		textAlign: 'center',
	},
	progressBar: {
		height: 8,
		borderRadius: 4,
	},
})

export default SyncAllFromBilibiliModal
