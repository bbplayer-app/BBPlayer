import { DownloadState, Orpheus, type DownloadTask } from '@bbplayer/orpheus'
import { LegendList } from '@legendapp/list/react-native'
import { useRouter } from 'expo-router'
import { useCallback } from 'react'
import { StyleSheet, View } from 'react-native'
import { Appbar, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import DownloadHeader from '@/features/downloads/DownloadHeader'
import DownloadTaskItem from '@/features/downloads/DownloadTaskItem'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import { orpheusQueryKeys, useDownloadTasks } from '@/hooks/queries/orpheus'
import { queryClient } from '@/lib/config/queryClient'
import { toastAndLogError } from '@/utils/error-handling'

const canRetryDownloadTask = (task: DownloadTask) =>
	!!task.track &&
	(task.state === DownloadState.FAILED || task.state === DownloadState.STOPPED)

const renderItem = ({ item }: { item: DownloadTask }) => {
	return <DownloadTaskItem initTask={item} />
}

export default function DownloadPage() {
	const { colors } = useTheme()
	const router = useRouter()
	const insets = useSafeAreaInsets()

	const { data: tasks, isPending, isError, error } = useDownloadTasks()

	const haveTrack = useHasCurrentTrack()

	const header = (
		<Appbar.Header elevated>
			<Appbar.BackAction onPress={() => router.back()} />
			<Appbar.Content title='下载任务' />
		</Appbar.Header>
	)

	const keyExtractor = useCallback((item: DownloadTask) => item.id, [])

	if (isPending) {
		return (
			<View style={[styles.container, { backgroundColor: colors.background }]}>
				{header}
				<ActivityIndicator
					size='large'
					color={colors.primary}
					style={{ flex: 1 }}
				/>
			</View>
		)
	}

	if (isError) {
		return (
			<View style={[styles.container, { backgroundColor: colors.background }]}>
				{header}
				<Text
					variant='bodyMedium'
					style={{ color: colors.error, padding: 16 }}
				>
					加载下载任务失败: {error.message}
				</Text>
			</View>
		)
	}

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			{header}

			<DownloadHeader
				taskCount={tasks.length}
				retryableCount={tasks.filter(canRetryDownloadTask).length}
				onRetryAll={async () => {
					const promises = tasks
						.filter(canRetryDownloadTask)
						.map((task) => {
							if (task.state === DownloadState.STOPPED) {
								return Orpheus.resumeDownload(task.id)
							}

							if (task.track) {
								return Orpheus.retryDownload(task.track)
							}

							return undefined
						})
						.filter(Boolean) as Promise<void>[]

					const failed = (await Promise.allSettled(promises)).find(
						(result) => result.status === 'rejected',
					)

					if (failed) {
						toastAndLogError(
							'部分任务重新下载失败',
							failed.reason,
							'UI.Download',
						)
					}

					await queryClient.invalidateQueries({
						queryKey: orpheusQueryKeys.downloadTasks(),
					})
				}}
				onClearAll={async () => {
					await Orpheus.clearUncompletedDownloadTasks()
					await queryClient.invalidateQueries({
						queryKey: orpheusQueryKeys.downloadTasks(),
					})
				}}
			/>

			<View style={styles.listContainer}>
				<LegendList
					data={tasks}
					renderItem={renderItem}
					keyExtractor={keyExtractor}
					recycleItems
					contentContainerStyle={{
						paddingBottom: haveTrack ? 70 + insets.bottom : insets.bottom,
					}}
				/>
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	listContainer: {
		flex: 1,
	},
})
