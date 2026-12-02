import { debugTriggerNativeError } from '@bbplayer/native'
import { Orpheus } from '@bbplayer/orpheus'
import { TrueSheet } from '@lodev09/react-native-true-sheet'
import * as Sentry from '@sentry/react-native'
import dayjs from 'dayjs'
import { asc, sql } from 'drizzle-orm'
import * as DocumentPicker from 'expo-document-picker'
import { Directory, File, Paths } from 'expo-file-system'
import { router } from 'expo-router'
import * as Updates from 'expo-updates'
import { useRef, useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { Dialog, Portal, Text, TextInput, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import AnimatedModalOverlay from '@/components/common/AnimatedModalOverlay'
import Button from '@/components/common/Button'
import { SectionErrorBoundary } from '@/components/error-boundary'
import { alert } from '@/components/modals/AlertModal'
import { SyncFailuresSheet } from '@/features/playlist/local/components/SyncFailuresSheet'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import { useModalStore } from '@/hooks/stores/useModalStore'
import db, { expoDb } from '@/lib/db/db'
import * as schema from '@/lib/db/schema'
import { sharedPlaylistFacade } from '@/lib/facades/sharedPlaylist'
import lyricService from '@/lib/services/lyricService'
import { setUpdateChannelOverride } from '@/lib/services/updateTelemetry'
import { toastAndLogError } from '@/utils/error-handling'
import log, { reportErrorToSentry } from '@/utils/log'
import { storage } from '@/utils/mmkv'
import toast from '@/utils/toast'

const logger = log.extend('TestPage')

async function queryPlayHistoryByDateRange(startTime: number, endTime: number) {
	return db
		.select()
		.from(schema.playHistory)
		.where(
			sql`${schema.playHistory.startTime} BETWEEN ${startTime} AND ${endTime}
                        OR (${schema.playHistory.startTime} * 1000) BETWEEN ${startTime} AND ${endTime}`,
		)
}

const telemetryLogger = log.extend('UI.Test.Telemetry')

// 以下用于验证 Sentry 上报：敏感字段都是假数据，上报后应当被脱敏

/** 播放一个不是音频的地址，原生播放器解析失败，走完整的 onPlayerError 流程 */
async function triggerPlayerError() {
	await Orpheus.addToEnd(
		[
			{
				id: 'debug::player-error',
				url: 'https://www.bilibili.com/robots.txt',
				title: '测试播放错误',
				artist: 'BBPlayer',
			},
		],
		'debug::player-error',
	)
	toast.info('已开始播放一个无效音频，稍后会触发播放错误')
}

function triggerJsLogs() {
	telemetryLogger.info('telemetry.js.info', {
		'telemetry.sample_id': 'js-info',
		'bilibili.bvid': 'BV1TWBvBMExU',
	})
	telemetryLogger.warning('telemetry.js.warning', {
		'telemetry.sample_id': 'js-warning',
	})
	toast.success('已输出 JS 日志')
}

function triggerJsError() {
	reportErrorToSentry(
		new Error('BBPlayer 测试 JS 错误 access_key=abcdef'),
		'测试页手动触发',
		'UI.Test',
	)
	toast.success('已上报 JS 错误')
}

function triggerUnhandledJsError() {
	setTimeout(() => {
		throw new Error('BBPlayer 测试未捕获的 JS 错误')
	}, 0)
}

function triggerNativeError() {
	debugTriggerNativeError()
	toast.success('已输出原生日志并上报原生异常')
}

function RenderCrash({ message }: { message: string }): null {
	throw new Error(message)
}

async function importMMKVFiles() {
	const result = await DocumentPicker.getDocumentAsync({
		type: '*/*',
		copyToCacheDirectory: true,
		multiple: true,
	})

	if (result.canceled) return

	const mmkvDir = new Directory(Paths.document, 'mmkv')

	if (!mmkvDir.exists) {
		mmkvDir.create()
	}

	for (const asset of result.assets) {
		const pickedFile = new File(asset.uri)
		const targetFile = new File(mmkvDir, asset.name)

		if (targetFile.exists) {
			targetFile.delete()
		}

		pickedFile.copySync(targetFile)
	}

	toast.success('MMKV 导入成功')
}

export default function TestPage() {
	const [loading, setLoading] = useState(false)
	const [crashScreen, setCrashScreen] = useState(false)
	const [crashSection, setCrashSection] = useState(false)
	const syncFailuresSheetRef = useRef<TrueSheet>(null)
	const { isUpdatePending } = Updates.useUpdates()
	const insets = useSafeAreaInsets()
	const { colors } = useTheme()
	const haveTrack = useCurrentTrack()
	const [updateChannel, setUpdateChannel] = useState('')

	const [updateChannelModalVisible, setUpdateChannelModalVisible] =
		useState(false)

	const [queryDate, setQueryDate] = useState('')

	const testCheckUpdate = async () => {
		setLoading(true)

		try {
			const result = await Updates.checkForUpdateAsync()
			toast.success('检查更新结果', {
				description: `isAvailable: ${result.isAvailable}, whyNotAvailable: ${result.reason}, isRollbackToEmbedding: ${result.isRollBackToEmbedded}`,
				duration: Number.POSITIVE_INFINITY,
			})
		} catch (error) {
			toast.error('检查更新失败', { description: String(error) })
		} finally {
			setLoading(false)
		}
	}

	const testUpdatePackage = async () => {
		setLoading(true)

		try {
			if (isUpdatePending) {
				expoDb.closeSync()
				await Updates.reloadAsync()

				return
			}

			const result = await Updates.checkForUpdateAsync()

			if (!result.isAvailable) {
				toast.error('没有可用的更新', {
					description: '当前已是最新版本',
				})

				return
			}

			const updateResult = await Updates.fetchUpdateAsync()

			if (updateResult.isNew) {
				toast.success('有新版本可用', {
					description: '现在更新',
				})
				setTimeout(() => {
					expoDb.closeSync()
					void Updates.reloadAsync()
				}, 1000)
			}
		} catch (error) {
			toast.error('更新失败', { description: String(error) })
		} finally {
			setLoading(false)
		}
	}

	const saveUpdateChannel = async (
		channel: string,
		checkForUpdate: boolean,
	) => {
		setLoading(true)

		try {
			await setUpdateChannelOverride(channel)
			setUpdateChannelModalVisible(false)

			if (checkForUpdate) {
				await testCheckUpdate()
			}
		} catch (error) {
			toast.error('设置热更新渠道失败', { description: String(error) })
		} finally {
			setLoading(false)
		}
	}

	const handleDeleteAllDownloadRecords = () => {
		alert(
			'清除下载缓存',
			'是否清除所有下载缓存？包括下载记录、数据库记录以及实际文件',
			[
				{
					text: '取消',
				},
				{
					text: '确定',
					onPress: async () => {
						setLoading(true)

						try {
							await Orpheus.removeAllDownloads()
							logger.info('downloads.clear.completed')
							toast.success('清除下载缓存成功')
						} catch (error) {
							toastAndLogError('清除下载缓存失败', error, 'TestPage')
						}

						setLoading(false)
					},
				},
			],
			{ cancelable: true },
		)
	}

	const clearAllLyrcis = () => {
		const clearAction = () => {
			setLoading(true)
			const result = lyricService.clearAllLyrics()

			if (result.isOk()) {
				toast.success('清除成功')
			} else {
				toast.error('清除歌词失败', {
					description:
						result.error instanceof Error ? result.error.message : '未知错误',
				})
			}

			setLoading(false)
		}

		alert(
			'清除所有歌词',
			'是否清除所有已保存的歌词？下次播放时将重新从网络获取歌词',
			[
				{
					text: '取消',
				},
				{
					text: '确定',
					onPress: clearAction,
				},
			],
		)
	}

	const testPullSharedPlaylist = async () => {
		setLoading(true)

		try {
			const result = await sharedPlaylistFacade.pullChanges(44)

			if (result.isErr()) {
				toastAndLogError('拉取共享歌单失败', result.error, 'TestPage')
				setLoading(false)

				return
			}

			toast.success('拉取共享歌单成功', {
				description: `applied=${result.value.applied}`,
			})
		} catch (error) {
			toastAndLogError('拉取共享歌单失败', error, 'TestPage')
		}

		setLoading(false)
	}

	const dumpSyncQueue = async () => {
		setLoading(true)

		try {
			const rows = await db
				.select()
				.from(schema.playlistSyncQueue)
				.orderBy(asc(schema.playlistSyncQueue.id))

			logger.info('telemetry.sync_queue.inspected', {
				'telemetry.row_count': rows.length,
			})
			toast.success('队列表输出', {
				description: `rows=${rows.length}（详见日志）`,
			})
		} catch (error) {
			toastAndLogError('读取 playlist_sync_queue 失败', error, 'TestPage')
		}

		setLoading(false)
	}

	const openSyncFailuresSheet = () => {
		if (syncFailuresSheetRef.current) {
			void syncFailuresSheetRef.current.present()
		}
	}

	const handleImportDatabase = async () => {
		alert(
			'导入数据库',
			'导入将覆盖当前数据库并自动重启应用，是否继续？',
			[
				{ text: '取消' },
				{
					text: '确定',
					onPress: async () => {
						setLoading(true)

						try {
							const result = await DocumentPicker.getDocumentAsync({
								type: '*/*',
								copyToCacheDirectory: true,
							})

							if (result.canceled) {
								setLoading(false)

								return
							}

							const pickedFile = new File(result.assets[0].uri)
							const dbDir = new Directory(Paths.document, 'SQLite')
							const dbFile = new File(dbDir, 'db.db')

							if (!dbDir.exists) {
								dbDir.create()
							}

							expoDb.closeSync()

							// WAL 模式下旧的 -wal/-shm 会被套用到新文件上，必须一起删掉
							for (const file of [
								dbFile,
								new File(dbDir, 'db.db-wal'),
								new File(dbDir, 'db.db-shm'),
							]) {
								if (file.exists) {
									file.delete()
								}
							}

							pickedFile.copySync(dbFile)

							toast.success('导入成功')
						} catch (error) {
							toastAndLogError('导入数据库失败', error, 'TestPage')
						}

						setLoading(false)
					},
				},
			],
			{ cancelable: true },
		)
	}

	const handleImportMMKV = async () => {
		alert(
			'导入 MMKV 数据',
			'请同时选择 mmkv.default 和 mmkv.default.crc 文件进行导入。',
			[
				{ text: '取消' },
				{
					text: '确定',
					onPress: async () => {
						setLoading(true)

						try {
							await importMMKVFiles()
						} catch (error) {
							toastAndLogError('导入 MMKV 失败', error, 'TestPage')
						}

						setLoading(false)
					},
				},
			],
			{ cancelable: true },
		)
	}

	const handleQueryPlayHistoryByDate = async () => {
		if (!queryDate) {
			toast.error('请输入日期')

			return
		}

		const date = dayjs(queryDate, 'YYYY/MM/DD', true)

		if (!date.isValid()) {
			toast.error('日期格式不正确，请使用 YYYY/MM/DD')

			return
		}

		const startTime = date.startOf('day').valueOf()
		const endTime = date.endOf('day').valueOf()

		setLoading(true)

		try {
			const rows = await queryPlayHistoryByDateRange(startTime, endTime)

			logger.info('telemetry.play_history.inspected', {
				'playback.query_date': queryDate,
				'playback.row_count': rows.length,
			})
			toast.success(`查询成功: ${queryDate}`, {
				description: `共找到 ${rows.length} 条记录（详见日志）`,
			})
		} catch (error) {
			toastAndLogError('查询播放历史失败', error, 'TestPage')
		}

		setLoading(false)
	}

	const openModal = useModalStore((state) => state.open)

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<ScrollView
				style={[styles.scrollView, { paddingTop: insets.top + 30 }]}
				contentContainerStyle={{ paddingBottom: haveTrack ? 80 : 20 }}
				contentInsetAdjustmentBehavior='automatic'
			>
				{crashScreen && <RenderCrash message='BBPlayer 测试页面级渲染错误' />}
				<View style={styles.buttonContainer}>
					<Text variant='titleSmall'>错误边界测试</Text>
					<Button
						onPress={() => setCrashScreen(true)}
						style={styles.button}
					>
						页面渲染时抛错（页面级）
					</Button>
					<Button
						onPress={() => setCrashSection(true)}
						style={styles.button}
					>
						区块渲染时抛错（区块级）
					</Button>
					<SectionErrorBoundary
						name='test.section'
						onReset={() => setCrashSection(false)}
					>
						{crashSection && (
							<RenderCrash message='BBPlayer 测试区块级渲染错误' />
						)}
					</SectionErrorBoundary>
					<Text variant='titleSmall'>Sentry 上报测试</Text>
					<Button
						onPress={() => void triggerPlayerError()}
						style={styles.button}
					>
						触发播放器错误（PlayerError）
					</Button>
					<Button
						onPress={triggerNativeError}
						style={styles.button}
					>
						触发原生日志与原生异常
					</Button>
					<Button
						onPress={triggerJsLogs}
						style={styles.button}
					>
						输出 JS 日志（含敏感字段）
					</Button>
					<Button
						onPress={triggerJsError}
						style={styles.button}
					>
						上报 JS 错误
					</Button>
					<Button
						onPress={triggerUnhandledJsError}
						style={styles.button}
					>
						抛出未捕获的 JS 错误
					</Button>
					<Button
						onPress={() => Sentry.nativeCrash()}
						style={styles.button}
					>
						触发原生崩溃（会闪退）
					</Button>
					<Button
						mode='contained'
						onPress={() => router.navigate('/onboarding')}
						style={styles.button}
					>
						Onboarding 页面测试
					</Button>
					<Button
						mode='contained'
						onPress={() => {
							storage.set('first_open', true)
							expoDb.closeSync()
							const { DevSettings } = require('react-native')
							DevSettings.reload()
						}}
						style={styles.button}
					>
						重置 first_open 并重启
					</Button>
					<Button
						mode='contained'
						onPress={() => openModal('InputExternalPlaylistInfo', undefined)}
						loading={loading}
						style={styles.button}
					>
						同步外部歌单
					</Button>
					<Button
						onPress={testPullSharedPlaylist}
						loading={loading}
						style={styles.button}
					>
						测试共享歌单增量拉取
					</Button>
					<Button
						onPress={() => setUpdateChannelModalVisible(true)}
						loading={loading}
						style={styles.button}
					>
						更改热更新渠道
					</Button>
					<Button
						onPress={testCheckUpdate}
						loading={loading}
						style={styles.button}
					>
						查询是否有可热更新的包
					</Button>
					<Button
						onPress={testUpdatePackage}
						loading={loading}
						style={styles.button}
					>
						拉取热更新并重载
					</Button>
					<Button
						onPress={handleDeleteAllDownloadRecords}
						loading={loading}
						style={styles.button}
					>
						清空下载缓存
					</Button>
					<Button
						onPress={clearAllLyrcis}
						loading={loading}
						style={styles.button}
					>
						清空所有歌词缓存
					</Button>
					<Button
						onPress={() => Orpheus.clear()}
						loading={loading}
						style={styles.button}
					>
						清空播放器队列
					</Button>
					<Button
						onPress={dumpSyncQueue}
						loading={loading}
						style={styles.button}
					>
						输出 playlist_sync_queue
					</Button>
					<Button
						onPress={openSyncFailuresSheet}
						style={styles.button}
					>
						预览同步失败记录 Sheet
					</Button>
					<Button
						mode='contained'
						onPress={handleImportDatabase}
						loading={loading}
						style={styles.button}
					>
						导入数据库 (Import db.db)
					</Button>
					<Button
						mode='contained'
						onPress={handleImportMMKV}
						loading={loading}
						style={styles.button}
					>
						导入 MMKV 数据 (Import mmkv)
					</Button>

					<View style={{ marginTop: 16 }}>
						<TextInput
							mode='outlined'
							label='查询日期 (YYYY/MM/DD)'
							value={queryDate}
							onChangeText={setQueryDate}
							placeholder='例如 2024/03/22'
							style={{ marginBottom: 8 }}
						/>
						<Button
							mode='contained'
							onPress={handleQueryPlayHistoryByDate}
							loading={loading}
						>
							查询指定日期的播放历史
						</Button>
					</View>
				</View>
			</ScrollView>

			<Portal>
				<AnimatedModalOverlay
					visible={updateChannelModalVisible}
					onDismiss={() => setUpdateChannelModalVisible(false)}
				>
					<Dialog.Title>
						设置热更新渠道
						<Text style={{ color: 'red' }}>&thinsp;(高危)&thinsp;</Text>
					</Dialog.Title>
					<Dialog.Content>
						<Text style={{ color: 'red' }}>
							如果您不知道您正在做什么，请关闭此弹窗！
						</Text>
						<Text>
							{'\n'}
							（注意：所设置的 channel
							是持久化的，如果需要恢复请点击下面的按钮）
						</Text>
						<TextInput
							style={{ marginTop: 16 }}
							onChangeText={setUpdateChannel}
							mode='outlined'
							label='更新渠道'
						/>
					</Dialog.Content>
					<Dialog.Actions>
						<Button onPress={() => setUpdateChannelModalVisible(false)}>
							取消
						</Button>
						<Button onPress={() => void saveUpdateChannel('production', false)}>
							恢复默认
						</Button>
						<Button
							disabled={!updateChannel.trim()}
							onPress={() => void saveUpdateChannel(updateChannel.trim(), true)}
						>
							保存并查询是否有更新
						</Button>
					</Dialog.Actions>
				</AnimatedModalOverlay>
			</Portal>

			<SyncFailuresSheet
				ref={syncFailuresSheetRef}
				useMockData
			/>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	scrollView: {
		flex: 1,
		padding: 16,
	},
	buttonContainer: {
		marginBottom: 16,
	},
	button: {
		marginBottom: 8,
	},
})
