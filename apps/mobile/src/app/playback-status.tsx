import {
	Orpheus,
	type AudioDebugSection,
	type AudioQualityInfo,
} from '@bbplayer/orpheus'
import * as Clipboard from 'expo-clipboard'
import { Image } from 'expo-image'
import { useFocusEffect, useRouter } from 'expo-router'
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from 'react'
import { AppState, Platform, ScrollView, StyleSheet, View } from 'react-native'
import {
	Appbar,
	Button,
	Divider,
	Icon,
	Switch,
	Text,
	useTheme,
	type MD3Theme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import IconButton from '@/components/common/IconButton'
import DetailGroups, {
	CollapsibleGroup,
} from '@/components/playback-status/DetailGroups'
import HealthTiles from '@/components/playback-status/HealthTiles'
import SignalChain from '@/components/playback-status/SignalChain'
import { toneColors } from '@/components/playback-status/tone'
import { formatActualAudioQuality } from '@/constants/audioQuality'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import {
	buildPlaybackStatus,
	type ChainItem,
	type DismissedAlerts,
	isAlertDismissed,
	type PlaybackStateKind,
	pruneDismissedAlerts,
	type PlaybackStatus,
	type StatusAlert,
} from '@/lib/player/playbackStatus'
import { resolveTrackCover } from '@/utils/imageUrl'
import { formatDurationToHHMMSS } from '@/utils/time'
import toast from '@/utils/toast'

const REFRESH_INTERVAL_MS = 1000

/** 带宽折线保留最近多少个采样点（每秒一个） */
const BANDWIDTH_HISTORY_SIZE = 30

type TestOptionKey = 'testForceMediaCodec'

// 功耗测量时用来切换配置，同一个安装包就能测完所有组合
const TEST_OPTIONS: {
	key: TestOptionKey
	label: string
	description: string
	// 解码器在创建播放器时就定下来了，要重启才生效
	needsRestart: boolean
}[] = [
	{
		key: 'testForceMediaCodec',
		label: '强制 MediaCodec',
		description: 'PCM 也用系统解码器，不用 FFmpeg（重启 App 后生效）',
		needsRestart: true,
	},
]

function readTestOptions(): Record<TestOptionKey, boolean> {
	return {
		testForceMediaCodec: Orpheus.testForceMediaCodec,
	}
}

function formatSectionsAsText(sections: AudioDebugSection[]): string {
	return sections
		.map(
			(section) =>
				`[${section.title}]\n` +
				section.items.map((item) => `${item.label}: ${item.value}`).join('\n'),
		)
		.join('\n\n')
}

function formatClock(ms: number | null): string {
	return ms === null ? '—' : formatDurationToHHMMSS(Math.floor(ms / 1000))
}

const STATE_CHIP: Record<
	PlaybackStateKind,
	{ label: string; tone: 'good' | 'warn' | 'neutral' }
> = {
	playing: { label: '播放中', tone: 'good' },
	paused: { label: '已暂停', tone: 'neutral' },
	buffering: { label: '缓冲中', tone: 'warn' },
	ended: { label: '已播完', tone: 'neutral' },
	idle: { label: '未就绪', tone: 'neutral' },
}

interface ChipColors {
	bg: string
	fg: string
}

function stateChipColors(
	theme: MD3Theme,
	tone: 'good' | 'warn' | 'neutral',
): ChipColors {
	if (tone === 'warn') {
		const warn = toneColors(theme, 'warn')

		return { bg: warn.container, fg: warn.onContainer }
	}

	if (tone === 'good') {
		return {
			bg: theme.colors.primaryContainer,
			fg: theme.colors.onPrimaryContainer,
		}
	}

	return { bg: theme.colors.surfaceVariant, fg: theme.colors.onSurfaceVariant }
}

/** 页面可见且 App 在前台时每秒拉一次原生快照 */
function useAudioDebugSections() {
	const [sections, setSections] = useState<AudioDebugSection[]>([])
	const [error, setError] = useState<string | null>(null)
	const [loaded, setLoaded] = useState(false)

	useFocusEffect(
		useCallback(() => {
			let timer: ReturnType<typeof setInterval> | null = null
			let disposed = false

			const refresh = () => {
				Orpheus.getAudioDebugInfo()
					.then((result) => {
						if (disposed) return
						setSections(result)
						setError(null)
						setLoaded(true)
					})
					.catch((e: Error) => {
						if (disposed) return
						setError(e.message)
						setLoaded(true)
					})
			}

			const start = () => {
				if (timer) return
				refresh()
				timer = setInterval(refresh, REFRESH_INTERVAL_MS)
			}

			const stop = () => {
				if (timer) clearInterval(timer)
				timer = null
			}

			if (AppState.currentState === 'active') start()

			const subscription = AppState.addEventListener('change', (state) => {
				if (state === 'active') start()
				else stop()
			})

			return () => {
				disposed = true
				stop()
				subscription.remove()
			}
		}, []),
	)

	return { sections, error, loaded }
}

function useCurrentAudioQuality(trackKey: string | undefined) {
	const [info, setInfo] = useState<AudioQualityInfo | null>(null)

	useEffect(() => {
		let disposed = false
		// 事件比初始读取更新，收到过事件就不再用初始读取的结果覆盖
		let receivedEvent = false

		setInfo(null)

		if (trackKey === undefined) return

		// 热更新可能把新 JS 推到还没有这个原生方法的旧包上，拿不到就退回用编码名
		const read = async () => {
			try {
				const result = await Orpheus.getCurrentAudioQuality()

				if (!disposed && !receivedEvent) setInfo(result)
			} catch {
				// 忽略，音质标题会退回显示编码名
			}
		}

		void read()

		const subscription = Orpheus.addListener(
			'onAudioQualityChanged',
			(next) => {
				receivedEvent = true
				setInfo(next)
			},
		)

		return () => {
			disposed = true
			subscription.remove()
		}
	}, [trackKey])

	return info
}

/** 每次轮询拿到新快照就记一个点，带宽没变也记，折线才是按时间走的 */
function useBandwidthHistory(status: PlaybackStatus | null, trackKey?: string) {
	const [history, setHistory] = useState<number[]>([])

	useEffect(() => {
		setHistory([])
	}, [trackKey])

	useEffect(() => {
		const bandwidth = status?.bandwidthBps

		if (bandwidth === null || bandwidth === undefined) return

		setHistory((prev) => [...prev, bandwidth].slice(-BANDWIDTH_HISTORY_SIZE))
	}, [status])

	return history
}

function AlertCard({
	alert,
	onDismiss,
}: {
	alert: StatusAlert
	onDismiss: (alert: StatusAlert) => void
}) {
	const theme = useTheme()
	const tone = toneColors(theme, alert.tone)

	return (
		<View style={[styles.alert, { backgroundColor: tone.container }]}>
			<Icon
				source={alert.tone === 'err' ? 'alert-circle-outline' : 'alert-outline'}
				size={22}
				color={tone.onContainer}
			/>
			{/* 只把文字合成一个无障碍节点，关闭按钮要单独可聚焦 */}
			<View
				style={styles.alertBody}
				accessible
				accessibilityRole='alert'
				accessibilityLabel={[alert.title, alert.text]
					.filter(Boolean)
					.join('，')}
			>
				<Text
					variant='titleSmall'
					style={{ color: tone.onContainer }}
				>
					{alert.title}
				</Text>
				{alert.text ? (
					<Text
						variant='bodySmall'
						style={{ color: tone.onContainer, opacity: 0.85 }}
					>
						{alert.text}
					</Text>
				) : null}
			</View>
			<IconButton
				icon='close'
				size={18}
				iconColor={tone.onContainer}
				style={styles.alertClose}
				accessibilityLabel={`关闭提示：${alert.title}`}
				onPress={() => onDismiss(alert)}
			/>
		</View>
	)
}

function QualityHero({
	status,
	qualityInfo,
}: {
	status: PlaybackStatus
	qualityInfo: AudioQualityInfo | null
}) {
	const theme = useTheme()
	const { colors } = theme

	// 已缓存的旧曲目没有记录音质档位，原生会一直报 unknown，这时直接用编码名
	const knownQuality =
		qualityInfo?.actualKind === 'unknown' ? null : qualityInfo

	const tier =
		formatActualAudioQuality(knownQuality)?.title ?? status.codec ?? '识别中'

	const verdictColor =
		status.verdict.tone === 'ok'
			? colors.primary
			: toneColors(theme, status.verdict.tone).fg

	return (
		<View
			style={[styles.hero, { backgroundColor: colors.primaryContainer }]}
			accessible
			accessibilityLabel={`当前音质 ${tier}，${status.spec.join('，')}。${status.verdict.text}`}
		>
			<Text
				variant='labelMedium'
				style={{ color: colors.onPrimaryContainer, opacity: 0.75 }}
			>
				当前音质
			</Text>
			<Text
				variant='headlineMedium'
				style={[styles.heroTier, { color: colors.onPrimaryContainer }]}
			>
				{tier}
			</Text>
			{status.spec.length > 0 ? (
				<View style={styles.specRow}>
					{status.spec.map((part) => (
						<View
							key={part}
							style={[styles.spec, { backgroundColor: colors.surface }]}
						>
							<Text
								variant='labelLarge'
								style={[styles.num, { color: colors.onPrimaryContainer }]}
							>
								{part}
							</Text>
						</View>
					))}
				</View>
			) : null}
			<View
				style={[
					styles.heroDivider,
					{ backgroundColor: colors.onPrimaryContainer, opacity: 0.12 },
				]}
			/>
			<View style={styles.verdict}>
				<View style={[styles.verdictDot, { backgroundColor: verdictColor }]} />
				<Text
					variant='bodyMedium'
					style={[styles.verdictText, { color: colors.onPrimaryContainer }]}
				>
					{status.verdict.text}
				</Text>
			</View>
		</View>
	)
}

function SectionTitle({ children }: { children: string }) {
	const { colors } = useTheme()

	return (
		<Text
			variant='titleSmall'
			style={[styles.sectionTitle, { color: colors.primary }]}
		>
			{children}
		</Text>
	)
}

function TestOptions() {
	const { colors } = useTheme()
	const [options, setOptions] = useState(readTestOptions)

	useFocusEffect(
		useCallback(() => {
			setOptions(readTestOptions())
		}, []),
	)

	const toggle = (key: TestOptionKey, needsRestart: boolean) => {
		Orpheus[key] = !Orpheus[key]
		setOptions(readTestOptions())
		toast.success(
			needsRestart ? '已保存，彻底关闭并重新打开 App 后生效' : '已生效',
		)
	}

	return (
		<CollapsibleGroup title='测量开关'>
			{TEST_OPTIONS.map((option, index) => (
				<View key={option.key}>
					{index > 0 ? <Divider /> : null}
					<View style={styles.testRow}>
						<View style={styles.testLabel}>
							<Text variant='bodyMedium'>{option.label}</Text>
							<Text
								variant='bodySmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{option.description}
							</Text>
						</View>
						<Switch
							value={options[option.key]}
							onValueChange={() => toggle(option.key, option.needsRestart)}
							accessibilityLabel={option.label}
							accessibilityHint={option.description}
						/>
					</View>
				</View>
			))}
		</CollapsibleGroup>
	)
}

function EmptyState({
	title,
	description,
}: {
	title: string
	description: string
}) {
	const { colors } = useTheme()

	return (
		<View style={styles.empty}>
			<View
				style={[
					styles.emptyIcon,
					{ backgroundColor: colors.secondaryContainer },
				]}
			>
				<Icon
					source='waveform'
					size={32}
					color={colors.onSecondaryContainer}
				/>
			</View>
			<Text
				variant='titleMedium'
				style={styles.emptyTitle}
			>
				{title}
			</Text>
			<Text
				variant='bodyMedium'
				style={[styles.emptyText, { color: colors.onSurfaceVariant }]}
			>
				{description}
			</Text>
		</View>
	)
}

/**
 * 关掉的提示放在模块里，离开页面再回来仍然记得；
 * 次数再涨（又欠载了一次）或提示消失后再出现，会重新显示
 */
let dismissedAlertsStore: DismissedAlerts = new Map()
const dismissedAlertsListeners = new Set<() => void>()

function setDismissedAlerts(next: DismissedAlerts) {
	dismissedAlertsStore = next

	for (const listener of dismissedAlertsListeners) listener()
}

interface DismissedAlertsState {
	dismissed: DismissedAlerts
	dismissAlert: (alert: StatusAlert) => void
}

function useDismissedAlerts(): DismissedAlertsState {
	const dismissed = useSyncExternalStore(
		(listener) => {
			dismissedAlertsListeners.add(listener)

			return () => dismissedAlertsListeners.delete(listener)
		},
		() => dismissedAlertsStore,
	)

	const dismissAlert = useCallback((alert: StatusAlert) => {
		const next = new Map(dismissedAlertsStore)

		next.set(alert.id, alert.count)
		setDismissedAlerts(next)
	}, [])

	return { dismissed, dismissAlert }
}

function usePruneDismissedAlerts(alerts: StatusAlert[] | undefined) {
	useEffect(() => {
		if (alerts === undefined || dismissedAlertsStore.size === 0) return

		const next = pruneDismissedAlerts(dismissedAlertsStore, alerts)

		if (next.size !== dismissedAlertsStore.size) setDismissedAlerts(next)
	}, [alerts])
}

export default function PlaybackStatusScreen() {
	const router = useRouter()
	const theme = useTheme()
	const { colors } = theme
	const insets = useSafeAreaInsets()
	const track = useCurrentTrack()
	const { sections, error, loaded } = useAudioDebugSections()
	const { dismissed, dismissAlert } = useDismissedAlerts()

	const status = useMemo(
		() => buildPlaybackStatus(sections, dismissed),
		[sections, dismissed],
	)

	const visibleAlerts = useMemo(
		() =>
			status?.alerts.filter((alert) => !isAlertDismissed(alert, dismissed)) ??
			[],
		[status, dismissed],
	)

	usePruneDismissedAlerts(status?.alerts)
	const qualityInfo = useCurrentAudioQuality(track?.uniqueKey)
	const bandwidthHistory = useBandwidthHistory(status, track?.uniqueKey)

	const handleCopy = useCallback(() => {
		const header = track
			? `[曲目]\n${track.title} - ${track.artist?.name ?? '未知'}\n\n`
			: ''

		void Clipboard.setStringAsync(header + formatSectionsAsText(sections)).then(
			() => {
				toast.success('已复制诊断信息')
			},
		)
	}, [sections, track])

	const openModal = useModalStore((state) => state.open)

	const openChainItem = useCallback(
		(item: ChainItem) => {
			switch (item.key) {
				case 'loudness':
					router.push('/settings/playback')
					break
				case 'equalizer':
					router.push('/settings/equalizer')
					break
				case 'speed':
					openModal('PlaybackSpeed', undefined)
					break
			}
		},
		[router, openModal],
	)

	const hasTrack = track !== null && track !== undefined
	const isUnsupported = loaded && !error && sections.length === 0

	const cover = hasTrack
		? resolveTrackCover(track.uniqueKey, track.coverUrl)
		: undefined

	const renderBody = () => {
		if (error) {
			return (
				<EmptyState
					title='读取失败'
					description={error}
				/>
			)
		}

		if (!hasTrack) {
			return (
				<EmptyState
					title='还没有在播放'
					description='开始播放一首歌后，这里会显示音质、解码和输出的实时状态。'
				/>
			)
		}

		if (isUnsupported) {
			return (
				<EmptyState
					title={Platform.OS === 'android' ? '播放器还没准备好' : '暂不支持'}
					description={
						Platform.OS === 'android'
							? '稍等一下，播放器初始化后就会显示。'
							: '当前平台还拿不到播放管线的状态，目前只有 Android 支持。'
					}
				/>
			)
		}

		if (!status) return null

		const chip = stateChipColors(theme, STATE_CHIP[status.state].tone)
		const duration = status.durationMs ?? 0
		const played = duration > 0 ? (status.positionMs ?? 0) / duration : 0

		const buffered =
			duration > 0
				? ((status.positionMs ?? 0) + (status.bufferedAheadMs ?? 0)) / duration
				: 0

		return (
			<>
				<View style={styles.now}>
					<Image
						source={{ uri: cover ?? undefined }}
						style={[styles.cover, { backgroundColor: colors.surfaceVariant }]}
						recyclingKey={track.uniqueKey}
					/>
					<View style={styles.nowMeta}>
						<Text
							variant='titleMedium'
							numberOfLines={1}
						>
							{track.title}
						</Text>
						<Text
							variant='bodyMedium'
							numberOfLines={1}
							style={{ color: colors.onSurfaceVariant }}
						>
							{track.artist?.name ?? '未知'}
						</Text>
					</View>
					<View style={[styles.chip, { backgroundColor: chip.bg }]}>
						<View style={[styles.chipDot, { backgroundColor: chip.fg }]} />
						<Text
							variant='labelMedium'
							style={{ color: chip.fg }}
						>
							{STATE_CHIP[status.state].label}
						</Text>
					</View>
				</View>

				<View
					style={styles.progress}
					accessible
					accessibilityLabel={`播放到 ${formatClock(status.positionMs)}，共 ${formatClock(status.durationMs)}`}
				>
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
									width: `${Math.min(1, buffered) * 100}%`,
									backgroundColor: colors.primary,
									opacity: 0.3,
								},
							]}
						/>
						<View
							style={[
								styles.progressFill,
								{
									width: `${Math.min(1, played) * 100}%`,
									backgroundColor: colors.primary,
								},
							]}
						/>
					</View>
					<View style={styles.progressTimes}>
						<Text
							variant='labelSmall'
							style={[styles.num, { color: colors.onSurfaceVariant }]}
						>
							{formatClock(status.positionMs)}
						</Text>
						<Text
							variant='labelSmall'
							style={[styles.num, { color: colors.onSurfaceVariant }]}
						>
							{formatClock(status.durationMs)}
						</Text>
					</View>
				</View>

				{visibleAlerts.length > 0 ? (
					<View style={styles.alerts}>
						{visibleAlerts.map((alert) => (
							<AlertCard
								key={alert.id}
								alert={alert}
								onDismiss={dismissAlert}
							/>
						))}
					</View>
				) : null}

				<QualityHero
					status={status}
					qualityInfo={qualityInfo}
				/>

				<SectionTitle>信号路径</SectionTitle>
				<SignalChain
					nodes={status.chain}
					onItemPress={openChainItem}
				/>

				<SectionTitle>运行状况</SectionTitle>
				<HealthTiles
					bufferedAheadMs={status.bufferedAheadMs}
					isFullyCached={status.isFullyCached}
					bandwidthHistory={bandwidthHistory}
					bandwidthBps={status.bandwidthBps}
					underruns={status.underruns}
					errors={status.errors}
				/>
			</>
		)
	}

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<Appbar.Header>
				<Appbar.BackAction onPress={() => router.back()} />
				<Appbar.Content title='播放状态' />
				<Appbar.Action
					icon='content-copy'
					accessibilityLabel='复制诊断信息'
					disabled={sections.length === 0}
					onPress={handleCopy}
				/>
			</Appbar.Header>

			<ScrollView
				contentContainerStyle={[
					styles.scrollContent,
					// 有曲目时底部会浮着迷你播放条，和 following 页一样留出它的高度
					{ paddingBottom: insets.bottom + (hasTrack ? 70 : 0) + 32 },
				]}
			>
				<View style={styles.column}>
					{renderBody()}

					{sections.length > 0 ? (
						<>
							<SectionTitle>详细参数</SectionTitle>
							<DetailGroups sections={sections} />
						</>
					) : null}

					{Platform.OS === 'android' ? (
						<View style={styles.testOptions}>
							<TestOptions />
						</View>
					) : null}

					{sections.length > 0 ? (
						<Button
							mode='contained-tonal'
							icon='content-copy'
							onPress={handleCopy}
							style={styles.copyButton}
						>
							复制诊断信息
						</Button>
					) : null}
				</View>
			</ScrollView>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	scrollContent: {
		paddingHorizontal: 16,
	},
	column: {
		width: '100%',
		maxWidth: MAX_WIDTH.search,
		alignSelf: 'center',
	},
	num: {
		fontVariant: ['tabular-nums'],
	},
	now: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 14,
		paddingTop: 4,
	},
	cover: {
		width: 56,
		height: 56,
		borderRadius: 12,
	},
	nowMeta: {
		flex: 1,
		minWidth: 0,
	},
	chip: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 6,
		height: 28,
		paddingHorizontal: 10,
		borderRadius: 8,
	},
	chipDot: {
		width: 6,
		height: 6,
		borderRadius: 3,
	},
	progress: {
		marginTop: 16,
	},
	progressTrack: {
		height: 4,
		borderRadius: 2,
		overflow: 'hidden',
	},
	progressFill: {
		position: 'absolute',
		left: 0,
		top: 0,
		bottom: 0,
		borderRadius: 2,
	},
	progressTimes: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		marginTop: 6,
	},
	alerts: {
		gap: 8,
		marginTop: 16,
	},
	alert: {
		flexDirection: 'row',
		gap: 12,
		padding: 16,
		borderRadius: 20,
	},
	alertBody: {
		flex: 1,
		gap: 2,
	},
	alertClose: {
		margin: -8,
	},
	hero: {
		marginTop: 16,
		borderRadius: 28,
		padding: 20,
	},
	heroTier: {
		marginTop: 4,
		fontWeight: '600',
	},
	specRow: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 6,
		marginTop: 14,
	},
	spec: {
		borderRadius: 8,
		paddingHorizontal: 10,
		paddingVertical: 4,
	},
	heroDivider: {
		height: StyleSheet.hairlineWidth * 2,
		marginTop: 16,
		marginBottom: 12,
	},
	verdict: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
	},
	verdictDot: {
		width: 8,
		height: 8,
		borderRadius: 4,
	},
	verdictText: {
		flex: 1,
	},
	sectionTitle: {
		marginTop: 24,
		marginBottom: 10,
		marginLeft: 4,
	},
	testOptions: {
		marginTop: 8,
	},
	testRow: {
		flexDirection: 'row',
		alignItems: 'center',
		paddingVertical: 10,
		gap: 16,
	},
	testLabel: {
		flex: 1,
	},
	copyButton: {
		marginTop: 24,
	},
	empty: {
		alignItems: 'center',
		paddingTop: 64,
		paddingBottom: 32,
		paddingHorizontal: 24,
	},
	emptyIcon: {
		width: 72,
		height: 72,
		borderRadius: 36,
		alignItems: 'center',
		justifyContent: 'center',
	},
	emptyTitle: {
		marginTop: 20,
	},
	emptyText: {
		marginTop: 6,
		textAlign: 'center',
	},
})
