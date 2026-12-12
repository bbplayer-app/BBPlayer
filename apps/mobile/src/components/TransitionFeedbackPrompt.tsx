import {
	Orpheus,
	type TransitionHistoryRecord,
	type TransitionHistoryTrack,
	type TransitionInfo,
} from '@bbplayer/orpheus'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, Platform, StyleSheet, View } from 'react-native'
import { useMMKVBoolean } from 'react-native-mmkv'
import { Button, IconButton, Surface, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { usePlayerQueue } from '@/hooks/queries/orpheus'
import {
	AUTOMIX_FEEDBACK_ENABLED_KEY,
	saveTransitionFeedback,
	type TransitionRating,
} from '@/lib/player/transitionFeedback'
import { mmkv } from '@/utils/mmkv-instance'

/** 弹出后多久没选就自动收起（不记录） */
const SHOW_MS = 15_000

const RATINGS: { value: TransitionRating; label: string }[] = [
	{ value: 'good', label: '好听' },
	{ value: 'ok', label: '一般' },
	{ value: 'bad', label: '不好' },
]

/**
 * 过渡完成后问一句“上一次过渡怎么样”，只记录选择，不影响播放。
 * 开关在过渡调试页。
 */
export default function TransitionFeedbackPrompt() {
	const theme = useTheme()
	const insets = useSafeAreaInsets()
	const [enabled] = useMMKVBoolean(AUTOMIX_FEEDBACK_ENABLED_KEY, mmkv)
	const [info, setInfo] = useState<TransitionInfo | null>(null)
	const [record, setRecord] = useState<TransitionHistoryRecord | null>(null)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

	const clearTimer = useCallback(() => {
		if (timer.current) {
			clearTimeout(timer.current)
			timer.current = null
		}
	}, [])

	useEffect(() => {
		if (Platform.OS !== 'android' || !enabled) {
			setInfo(null)

			return
		}

		const subscription = Orpheus.addListener('onTransitionChanged', (event) => {
			if (event.phase !== 'done') return

			// 后台完成的过渡不在回来时补弹，避免一下子堆一堆
			if (AppState.currentState !== 'active') return

			clearTimer()
			setInfo(event)
			setRecord(null)
			timer.current = setTimeout(() => setInfo(null), SHOW_MS)
		})

		return () => {
			subscription.remove()
			clearTimer()
		}
	}, [enabled, clearTimer])

	const { data: queue = [] } = usePlayerQueue(info != null)

	useEffect(() => {
		if (!info) return

		let cancelled = false

		Orpheus.getLastTransitionRecord()
			.then((json) => {
				if (cancelled || !json) return
				// SAFETY: json 来自 Orpheus.getLastTransitionRecord()，只会是本模块写入的 TransitionHistoryRecord。
				const parsed = JSON.parse(json) as TransitionHistoryRecord

				if (parsed.outcome === 'done') setRecord(parsed)
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
		}
	}, [info])

	const trackOf = useCallback(
		(id?: string | null): TransitionHistoryTrack | null => {
			if (!id) return null
			const track = queue.find((item) => item.id === id)

			return { id, title: track?.title, artist: track?.artist }
		},
		[queue],
	)

	const close = useCallback(() => {
		clearTimer()
		setInfo(null)
	}, [clearTimer])

	const rate = useCallback(
		(rating: TransitionRating) => {
			if (!info) return

			const from = record?.from ?? trackOf(info.fromId)
			const to = record?.to ?? trackOf(info.toId)

			close()

			void (async () => {
				// 弹窗刚出来时历史可能还没读完，保存前再补一次
				let latest = record

				if (!latest) {
					try {
						const json = await Orpheus.getLastTransitionRecord()
						// SAFETY: 同上，历史记录由 Orpheus 序列化为 TransitionHistoryRecord。
						latest = json ? (JSON.parse(json) as TransitionHistoryRecord) : null
					} catch {
						latest = null
					}
				}

				await saveTransitionFeedback({
					schema: 1,
					at: Date.now(),
					rating,
					from,
					to,
					record: latest,
				})
			})()
		},
		[info, record, trackOf, close],
	)

	if (!info) return null

	const fromTitle =
		record?.from?.title ??
		trackOf(info.fromId)?.title ??
		info.fromId ??
		'上一首'

	const toTitle =
		record?.to?.title ?? trackOf(info.toId)?.title ?? info.toId ?? '下一首'

	return (
		<View
			pointerEvents='box-none'
			style={[styles.wrap, { paddingBottom: insets.bottom + 88 }]}
		>
			<Surface
				elevation={3}
				style={[
					styles.card,
					{ backgroundColor: theme.colors.elevation.level3 },
				]}
			>
				<View style={styles.header}>
					<View style={styles.titleBox}>
						<Text variant='titleSmall'>上一次过渡怎么样？</Text>
						<Text
							variant='bodySmall'
							numberOfLines={1}
							style={{ color: theme.colors.onSurfaceVariant }}
						>
							{fromTitle} → {toTitle}
						</Text>
					</View>
					<IconButton
						icon='close'
						size={18}
						onPress={close}
						accessibilityLabel='关闭'
					/>
				</View>
				<View style={styles.actions}>
					{RATINGS.map((rating) => (
						<Button
							key={rating.value}
							mode='contained-tonal'
							compact
							style={styles.action}
							onPress={() => rate(rating.value)}
						>
							{rating.label}
						</Button>
					))}
				</View>
			</Surface>
		</View>
	)
}

const styles = StyleSheet.create({
	wrap: {
		position: 'absolute',
		left: 0,
		right: 0,
		bottom: 0,
		paddingHorizontal: 12,
	},
	card: {
		borderRadius: 16,
		paddingHorizontal: 14,
		paddingTop: 10,
		paddingBottom: 12,
		gap: 6,
	},
	header: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	titleBox: {
		flex: 1,
		gap: 2,
	},
	actions: {
		flexDirection: 'row',
		gap: 8,
	},
	action: {
		flex: 1,
	},
})
