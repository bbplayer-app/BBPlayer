import type { TransitionInfo } from '@bbplayer/orpheus'
import { useProgress } from '@bbplayer/orpheus'
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Icon, Text, useTheme } from 'react-native-paper'
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated'

import {
	formatCountdown,
	isTransitionVisible,
	skipReasonLabel,
	TRANSITION_MODE_LABELS,
	transitionEndMs,
} from '@/features/player/utils/transition'

/** 过渡结束后徽章停留多久 */
const DONE_LINGER_MS = 2000

/**
 * 标题上方的过渡徽章：下一首分析完就出现并倒计时，过渡开始后填满进度，结束后停留片刻再消失。
 * 仅 Android（其他平台 transition 恒为 idle，不渲染）。
 */
export function TransitionBadge({
	info,
	currentTrackId,
	onPress,
}: {
	info: TransitionInfo
	currentTrackId: string | undefined
	onPress: () => void
}) {
	const { colors } = useTheme()
	const [doneExpired, setDoneExpired] = useState(false)
	const visible = isTransitionVisible(info, currentTrackId) && !doneExpired

	useEffect(() => {
		setDoneExpired(false)

		if (info.phase !== 'done') return
		const timer = setTimeout(() => setDoneExpired(true), DONE_LINGER_MS)

		return () => clearTimeout(timer)
	}, [info])

	if (!visible || !info.plan) return null

	return (
		<Animated.View
			entering={FadeIn.duration(250)}
			exiting={FadeOut.duration(400)}
			style={styles.row}
		>
			<Pressable
				onPress={onPress}
				accessibilityRole='button'
				accessibilityLabel='查看过渡详情'
				hitSlop={8}
			>
				<BadgeBody
					info={info}
					primary={colors.primary}
					onPrimary={colors.onPrimary}
					muted={colors.onSurfaceVariant}
				/>
			</Pressable>
		</Animated.View>
	)
}

function BadgeBody({
	info,
	primary,
	onPrimary,
	muted,
}: {
	info: TransitionInfo
	primary: string
	onPrimary: string
	muted: string
}) {
	const plan = info.plan!
	const label = TRANSITION_MODE_LABELS[plan.mode]

	if (info.phase === 'skipped') {
		return (
			<View style={[styles.capsule, { borderColor: muted, opacity: 0.7 }]}>
				<Icon
					source='transition-masked'
					size={14}
					color={muted}
				/>
				<Text style={[styles.text, { color: muted }]}>
					{skipReasonLabel(info.skipReason)}
				</Text>
			</View>
		)
	}

	if (info.phase === 'mixing' || info.phase === 'done') {
		return (
			<MixingCapsule
				info={info}
				label={label}
				primary={primary}
				onPrimary={onPrimary}
			/>
		)
	}

	return (
		<CountdownCapsule
			info={info}
			label={label}
			primary={primary}
		/>
	)
}

function CountdownCapsule({
	info,
	label,
	primary,
}: {
	info: TransitionInfo
	label: string
	primary: string
}) {
	const { position } = useProgress()
	const remain = info.plan!.cutMs - position * 1000

	return (
		<View style={[styles.capsule, { borderColor: primary }]}>
			<Icon
				source={info.plan!.mode === 'beat_mix' ? 'metronome' : 'transition'}
				size={14}
				color={primary}
			/>
			<Text style={[styles.text, { color: primary }]}>
				{label}
				{remain > 0 ? ` · ${formatCountdown(remain)}` : ''}
			</Text>
		</View>
	)
}

function MixingCapsule({
	info,
	label,
	primary,
	onPrimary,
}: {
	info: TransitionInfo
	label: string
	primary: string
	onPrimary: string
}) {
	const { position } = useProgress()
	const plan = info.plan!
	const span = transitionEndMs(plan) - plan.cutMs

	const progress =
		info.phase === 'done' || span <= 0
			? 1
			: Math.min(1, Math.max(0, (position * 1000 - plan.cutMs) / span))

	return (
		<View
			style={[
				styles.capsule,
				{ borderColor: primary, backgroundColor: `${primary}40` },
			]}
		>
			<View
				style={[
					StyleSheet.absoluteFill,
					{ backgroundColor: primary, width: `${progress * 100}%` },
				]}
			/>
			<Icon
				source={plan.mode === 'beat_mix' ? 'metronome' : 'transition'}
				size={14}
				color={onPrimary}
			/>
			<Text style={[styles.text, { color: onPrimary }]}>
				{info.phase === 'done' ? `已${label}` : `${label}中`}
			</Text>
		</View>
	)
}

const styles = StyleSheet.create({
	row: {
		flexDirection: 'row',
		marginBottom: 6,
	},
	capsule: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 4,
		borderWidth: 1,
		borderRadius: 999,
		paddingHorizontal: 10,
		paddingVertical: 3,
		overflow: 'hidden',
	},
	text: {
		fontSize: 12,
		lineHeight: 16,
		fontWeight: '600',
	},
})
