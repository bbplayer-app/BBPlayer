import { Orpheus, type PlaybackCacheStats } from '@bbplayer/orpheus'
import { useRouter } from 'expo-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Platform, ScrollView, StyleSheet, View } from 'react-native'
import {
	Appbar,
	Button,
	Divider,
	Icon,
	List,
	Text,
	useTheme,
	type MD3Theme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import SettingsSectionTitle from '@/components/common/SettingsSectionTitle'
import { useSettingsSplit } from '@/components/layout/SettingsNavigation'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import { usePlaybackCacheStats } from '@/hooks/queries/orpheus'
import { useScreenTransitionReady } from '@/hooks/router/useScreenTransitionReady'
import { toastAndLogError } from '@/utils/error-handling'
import { formatBytes } from '@/utils/format'
import { formatRelativeTime } from '@/utils/time'
import toast from '@/utils/toast'

const REFRESH_INTERVAL_MS = 2000

/** 最近窗口最多回看的时长；轮询间隔的整数倍，避免窗口抖动。 */
const SAMPLE_WINDOW_MS = 10_000

/** 窗口内读取量太少时先不下结论（320 kbps 播放 5 秒约 200 KB）。 */
const MIN_WINDOW_READ_BYTES = 200 * 1024

/** LRU 缓存接近上限才可能发生颠簸。 */
const FULL_RATIO = 0.9
const THRASH_HIT_RATE = 0.3

interface CacheSample {
	at: number
	stats: PlaybackCacheStats
}

interface CacheWindow {
	sampledMs: number
	readBytes: number
	hitBytes: number
	networkBytes: number
	evictedBytes: number
	hitRate: number | null
}

type VerdictTone = 'good' | 'warn' | 'bad' | 'neutral'

interface Verdict {
	tone: VerdictTone
	title: string
	description: string
}

const VERDICT_ICON: Record<VerdictTone, string> = {
	good: 'check-circle-outline',
	warn: 'alert-outline',
	bad: 'alert-circle-outline',
	neutral: 'information-outline',
}

function verdictPalette(theme: MD3Theme, tone: VerdictTone) {
	const { colors } = theme

	switch (tone) {
		case 'good':
			return {
				fg: colors.primary,
				container: colors.primaryContainer,
				onContainer: colors.onPrimaryContainer,
			}
		case 'warn':
			return {
				fg: colors.tertiary,
				container: colors.tertiaryContainer,
				onContainer: colors.onTertiaryContainer,
			}
		case 'bad':
			return {
				fg: colors.error,
				container: colors.errorContainer,
				onContainer: colors.onErrorContainer,
			}
		default:
			return {
				fg: colors.onSurfaceVariant,
				container: colors.surfaceVariant,
				onContainer: colors.onSurfaceVariant,
			}
	}
}

function formatPercent(ratio: number | null): string {
	if (ratio === null || !Number.isFinite(ratio)) return '—'

	return `${(ratio * 100).toFixed(1)}%`
}

function formatRate(bytes: number, sampledMs: number): string {
	if (sampledMs <= 0) return '—'

	return `${formatBytes(bytes / (sampledMs / 1000))}/s`
}

function computeWindow(samples: CacheSample[]): CacheWindow | null {
	if (samples.length < 2) return null

	const first = samples[0]
	const last = samples[samples.length - 1]
	const sampledMs = last.at - first.at

	if (sampledMs <= 0) return null

	const hitBytes = last.stats.hitBytes - first.stats.hitBytes
	const networkBytes = last.stats.networkBytes - first.stats.networkBytes
	const evictedBytes = last.stats.evictedBytes - first.stats.evictedBytes

	// 计数器被重置时别把负值当成流量
	if (hitBytes < 0 || networkBytes < 0 || evictedBytes < 0) return null

	const readBytes = hitBytes + networkBytes

	return {
		sampledMs,
		readBytes,
		hitBytes,
		networkBytes,
		evictedBytes,
		hitRate: readBytes > 0 ? hitBytes / readBytes : null,
	}
}

function evaluateVerdict(
	stats: PlaybackCacheStats | undefined,
	window: CacheWindow | null,
): Verdict {
	if (!stats) {
		return {
			tone: 'neutral',
			title: '读取中',
			description: '正在等待原生缓存统计。',
		}
	}

	if (!window || window.readBytes < MIN_WINDOW_READ_BYTES) {
		return {
			tone: 'neutral',
			title: '采样中',
			description: '播放一会儿后再看；命中率按最近一段时间的读取字节计算。',
		}
	}

	const usageRatio =
		stats.maxSizeBytes > 0 ? stats.cacheSizeBytes / stats.maxSizeBytes : 0

	const hitRate = window.hitRate ?? 0
	const isEvicting = window.evictedBytes > 0

	if (usageRatio >= FULL_RATIO && isEvicting && hitRate < THRASH_HIT_RATE) {
		return {
			tone: 'bad',
			title: '疑似缓存颠簸',
			description:
				'缓存已接近上限，短时间内持续淘汰旧内容，但读取命中率仍然很低。',
		}
	}

	if (isEvicting && hitRate < 0.5) {
		return {
			tone: 'warn',
			title: '命中率偏低',
			description: '最近有淘汰发生；如果刚开始播放，也可能只是缓存仍在填充。',
		}
	}

	if (hitRate < 0.5) {
		return {
			tone: 'neutral',
			title: '缓存尚未命中',
			description: '当前读取主要来自网络，继续播放观察是否复用已缓存的内容。',
		}
	}

	return {
		tone: 'good',
		title: '缓存命中正常',
		description: '最近的读取大部分来自本地 LRU 缓存。',
	}
}

function StatRow({
	title,
	description,
	value,
	divider,
}: {
	title: string
	description?: string
	value: string
	divider?: boolean
}) {
	const colors = useTheme().colors

	return (
		<>
			{divider && <Divider style={styles.divider} />}
			<List.Item
				title={title}
				description={description}
				right={() => <Text style={styles.value}>{value}</Text>}
				titleStyle={styles.rowTitle}
				descriptionStyle={{ color: colors.onSurfaceVariant }}
			/>
		</>
	)
}

export default function MusicCacheDebugPage() {
	const router = useRouter()
	const split = useSettingsSplit()
	const theme = useTheme()
	const { colors } = theme
	const insets = useSafeAreaInsets()
	const haveTrack = useHasCurrentTrack()
	const isReady = useScreenTransitionReady()
	const isAndroid = Platform.OS === 'android'
	const [window, setWindow] = useState<CacheWindow | null>(null)
	const [isResetting, setIsResetting] = useState(false)
	const samplesRef = useRef<CacheSample[]>([])

	const {
		data: stats,
		isError,
		error,
		refetch,
	} = usePlaybackCacheStats(isAndroid && isReady, REFRESH_INTERVAL_MS)

	useEffect(() => {
		if (!stats) return

		const now = Date.now()
		const samples = samplesRef.current
		const prev = samples[samples.length - 1]

		// 原生统计被重置：丢掉旧样本，从新的累计值重新采样
		if (
			prev &&
			(stats.hitBytes < prev.stats.hitBytes ||
				stats.networkBytes < prev.stats.networkBytes ||
				stats.evictedBytes < prev.stats.evictedBytes)
		) {
			samples.length = 0
		}

		samples.push({ at: now, stats })

		while (samples.length > 1 && now - samples[0].at > SAMPLE_WINDOW_MS) {
			samples.shift()
		}

		setWindow(computeWindow(samples))
	}, [stats])

	const verdict = useMemo(() => evaluateVerdict(stats, window), [stats, window])
	const palette = verdictPalette(theme, verdict.tone)

	const totalReadBytes = stats ? stats.hitBytes + stats.networkBytes : 0

	const hitRate =
		stats && totalReadBytes > 0 ? stats.hitBytes / totalReadBytes : null

	const usageRatio =
		stats && stats.maxSizeBytes > 0
			? stats.cacheSizeBytes / stats.maxSizeBytes
			: 0

	const usagePercent = Math.min(100, Math.max(0, usageRatio * 100))

	const windowSeconds = window
		? Math.max(1, Math.round(window.sampledMs / 1000))
		: 0

	const resetStats = async () => {
		if (isResetting) return
		setIsResetting(true)

		try {
			await Orpheus.resetPlaybackCacheStats()
			samplesRef.current = []
			setWindow(null)
			await refetch()
			toast.success('缓存统计已重置')
		} catch (e) {
			toastAndLogError('重置缓存统计失败', e, 'MusicCacheSettings')
		} finally {
			setIsResetting(false)
		}
	}

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<Appbar.Header>
				{!split && <Appbar.BackAction onPress={() => router.back()} />}
				<Appbar.Content title='音乐缓存' />
			</Appbar.Header>
			<ScrollView
				contentContainerStyle={[
					styles.content,
					{ paddingBottom: insets.bottom + (haveTrack ? 90 : 20) },
				]}
			>
				{isAndroid ? (
					<>
						<View
							style={[styles.verdict, { backgroundColor: palette.container }]}
						>
							<Icon
								source={VERDICT_ICON[verdict.tone]}
								size={22}
								color={palette.fg}
							/>
							<View style={styles.verdictText}>
								<Text
									variant='titleSmall'
									style={{ color: palette.onContainer }}
								>
									{verdict.title}
								</Text>
								<Text
									variant='bodySmall'
									style={{ color: palette.onContainer, opacity: 0.85 }}
								>
									{verdict.description}
								</Text>
							</View>
						</View>

						<View
							testID='music-cache-stats'
							style={[styles.card, { backgroundColor: colors.surfaceVariant }]}
						>
							<Text
								variant='labelLarge'
								style={{ color: colors.onSurfaceVariant }}
							>
								累计命中率
							</Text>
							<Text
								variant='displaySmall'
								style={[styles.hitRate, { color: colors.onSurface }]}
							>
								{formatPercent(hitRate)}
							</Text>
							<Text
								variant='bodySmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{stats
									? `${formatBytes(stats.hitBytes)} 来自缓存 / ${formatBytes(
											totalReadBytes,
										)} 总读取`
									: '正在读取…'}
							</Text>
						</View>

						<SettingsSectionTitle title='缓存占用' />
						<View style={styles.usageCard}>
							<View style={styles.usageHeader}>
								<Text variant='titleMedium'>
									{stats
										? `${formatBytes(stats.cacheSizeBytes)} / ${formatBytes(
												stats.maxSizeBytes,
											)}`
										: '正在读取…'}
								</Text>
								<Text style={{ color: colors.onSurfaceVariant }}>
									{stats ? `${usagePercent.toFixed(1)}%` : '—'}
								</Text>
							</View>
							<View
								style={[
									styles.progressTrack,
									{ backgroundColor: colors.surfaceVariant },
								]}
							>
								<View
									style={[
										styles.progressFill,
										{
											width: `${usagePercent}%`,
											backgroundColor:
												usageRatio >= FULL_RATIO
													? colors.error
													: colors.primary,
										},
									]}
								/>
							</View>
							<Text
								variant='bodySmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{stats?.entryCount ?? 0} 个缓存条目
							</Text>
						</View>

						<SettingsSectionTitle title='最近读取' />
						<View style={styles.list}>
							{window ? (
								<>
									<StatRow
										title={`最近 ${windowSeconds} 秒命中率`}
										value={formatPercent(window.hitRate)}
									/>
									<StatRow
										title='缓存读取'
										value={`${formatBytes(window.hitBytes)} · ${formatRate(
											window.hitBytes,
											window.sampledMs,
										)}`}
										divider
									/>
									<StatRow
										title='网络读取'
										value={`${formatBytes(window.networkBytes)} · ${formatRate(
											window.networkBytes,
											window.sampledMs,
										)}`}
										divider
									/>
									<StatRow
										title='LRU 淘汰'
										value={
											window.evictedBytes > 0
												? `${formatBytes(window.evictedBytes)} · ${formatRate(
														window.evictedBytes,
														window.sampledMs,
													)}`
												: '无'
										}
										divider
									/>
								</>
							) : (
								<List.Item
									title='正在采样'
									description='至少两个采样点之后才能计算窗口命中率。'
								/>
							)}
						</View>

						<SettingsSectionTitle title='累计统计' />
						<View style={styles.list}>
							<StatRow
								title='统计开始'
								description='跨启动累计'
								value={
									stats && stats.startedAtEpochMs > 0
										? formatRelativeTime(stats.startedAtEpochMs)
										: '—'
								}
							/>
							<StatRow
								title='缓存读取'
								description={`命中 ${stats?.hitCount ?? 0} 次`}
								value={formatBytes(stats?.hitBytes ?? 0)}
								divider
							/>
							<StatRow
								title='网络读取'
								description='缓存未命中的部分'
								value={formatBytes(stats?.networkBytes ?? 0)}
								divider
							/>
							<StatRow
								title='LRU 淘汰'
								description={`${stats?.evictionCount ?? 0} 次驱逐`}
								value={formatBytes(stats?.evictedBytes ?? 0)}
								divider
							/>
							<StatRow
								title='缓存被忽略'
								description='缓存不可用时绕过缓存的次数'
								value={`${stats?.cacheIgnoredCount ?? 0} 次`}
								divider
							/>
						</View>

						{isError && (
							<Text style={[styles.error, { color: colors.error }]}>
								读取缓存统计失败：{error?.message ?? '未知错误'}
							</Text>
						)}

						<Button
							testID='music-cache-reset'
							mode='outlined'
							icon='restart'
							loading={isResetting}
							disabled={isResetting}
							onPress={() => void resetStats()}
						>
							重置统计
						</Button>
						<Text
							variant='bodySmall'
							style={[styles.footnote, { color: colors.onSurfaceVariant }]}
						>
							命中率按读取字节计算，统计跨启动累计，点击重置后从零开始。缓存已满、淘汰持续发生且命中率仍然很低时，通常说明发生了缓存颠簸。
						</Text>
					</>
				) : (
					<Text
						style={[styles.unsupported, { color: colors.onSurfaceVariant }]}
					>
						音乐缓存统计目前仅支持 Android。
					</Text>
				)}
			</ScrollView>
		</View>
	)
}

const styles = StyleSheet.create({
	container: { flex: 1 },
	content: { paddingHorizontal: 20, paddingTop: 16, gap: 8 },
	verdict: {
		alignItems: 'flex-start',
		borderRadius: 16,
		flexDirection: 'row',
		gap: 12,
		padding: 16,
	},
	verdictText: { flex: 1, gap: 2 },
	card: {
		borderRadius: 20,
		gap: 4,
		marginTop: 8,
		padding: 20,
	},
	hitRate: { fontVariant: ['tabular-nums'], fontWeight: '600' },
	usageCard: { gap: 8, marginVertical: 8 },
	usageHeader: {
		alignItems: 'center',
		flexDirection: 'row',
		justifyContent: 'space-between',
	},
	progressTrack: {
		borderRadius: 4,
		height: 8,
		overflow: 'hidden',
	},
	progressFill: { borderRadius: 4, height: 8 },
	list: { marginBottom: 8 },
	divider: { marginVertical: 2 },
	rowTitle: { fontSize: 15 },
	value: { fontVariant: ['tabular-nums'], marginLeft: 12 },
	error: { marginTop: 8, textAlign: 'center' },
	unsupported: { marginTop: 16, textAlign: 'center' },
	footnote: { lineHeight: 18, marginTop: 4, textAlign: 'center' },
})
