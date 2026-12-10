import type { BeatGrid, TransitionInfo } from '@bbplayer/orpheus'
import { useBeatGrid, useIsPlaying, useTransitionInfo } from '@bbplayer/orpheus'
import { useEffect } from 'react'
import type { SharedValue } from 'react-native-reanimated'
import { useFrameCallback, useSharedValue } from 'react-native-reanimated'

import useSmoothProgress from '@/hooks/player/useSmoothProgress'

/** 拍点后脉冲衰减的时间常数（毫秒） */
const PULSE_DECAY_MS = 150

/** 平时只在小节首拍脉冲，这是最满的段落里的强度 */
const DOWNBEAT_LEVEL = 0.35

/** 对拍混音两首重叠最多时额外加上的强度，每拍都有 */
const MIX_BEAT_LEVEL = 0.55

/** 编曲密度（dB，0 为这首最满）映射到强度：低于这个值的安静段落不脉冲 */
const DENSITY_FLOOR_DB = -15

/** 没有密度数据时按这个强度 */
const DEFAULT_DENSITY_LEVEL = 0.6

const BAR_BEATS = 4

interface PulseSegment {
	fromMs: number
	toMs: number
	firstBeatMs: number
	periodMs: number
	downbeatMs: number
	density: number[]
	tailDensityFromBeat: number
	tailDensity: number[]
}

interface PulseState {
	trackId: string | null
	segments: PulseSegment[]
	/** 对拍混音的重叠区间（当前这首的媒体时间），没有时 mixFromMs >= mixToMs */
	mixFromMs: number
	mixToMs: number
	/** 普通过渡开始淡出的时间：之后的脉冲随上一首一起淡掉 */
	fadeFromMs: number
	fadeToMs: number
}

const EMPTY: PulseState = {
	trackId: null,
	segments: [],
	mixFromMs: 0,
	mixToMs: 0,
	fadeFromMs: Infinity,
	fadeToMs: Infinity,
}

function toState(
	grid: BeatGrid | null,
	transition: TransitionInfo,
): PulseState {
	if (!grid) return EMPTY

	const segments = grid.segments.map((s) => ({
		fromMs: s.fromMs,
		toMs: s.toMs,
		firstBeatMs: s.firstBeatMs,
		periodMs: s.periodMs,
		downbeatMs: s.downbeatMs ?? Number.NaN,
		density: s.density,
		tailDensityFromBeat: s.tailDensityFromBeat ?? Number.MAX_SAFE_INTEGER,
		tailDensity: s.tailDensity ?? [],
	}))

	const plan = transition.fromId === grid.trackId ? transition.plan : undefined

	const active =
		transition.phase === 'armed' ||
		transition.phase === 'mixing' ||
		transition.phase === 'planned'

	if (!plan || !active) return { ...EMPTY, trackId: grid.trackId, segments }
	const fadeFromMs = plan.cutMs + plan.outHoldMs
	const fadeToMs = fadeFromMs + plan.outFadeMs

	if (plan.mode === 'beat_mix') {
		return {
			trackId: grid.trackId,
			segments,
			mixFromMs: plan.cutMs + plan.inOffsetMs,
			mixToMs: fadeToMs,
			fadeFromMs: Infinity,
			fadeToMs: Infinity,
		}
	}

	return { ...EMPTY, trackId: grid.trackId, segments, fadeFromMs, fadeToMs }
}

/**
 * 背景跟拍：返回 0–1 左右的脉冲强度，拍点处跳起再衰减。
 *
 * 平时只在小节首拍轻轻跳一下，强度随当前段落的编曲密度变化；对拍混音时两首的拍子对齐，
 * 每拍都跳，两首同时响得越多越明显。普通过渡不加强，随上一首淡出一起淡掉。
 * 没有可信的节拍网格时恒为 0。
 */
export function useBeatPulse(enabled: boolean): SharedValue<number> {
	const grid = useBeatGrid(enabled)
	const transition = useTransitionInfo()
	const { position } = useSmoothProgress()
	const pulse = useSharedValue(0)
	const state = useSharedValue<PulseState>(EMPTY)

	useEffect(() => {
		state.set(toState(grid, transition))
	}, [grid, transition, state])

	const frame = useFrameCallback(() => {
		'worklet'
		const s = state.value
		const posMs = position.value * 1000
		let seg: PulseSegment | null = null

		for (const candidate of s.segments) {
			if (posMs >= candidate.fromMs && posMs < candidate.toMs) {
				seg = candidate
				break
			}
		}

		if (!seg || seg.periodMs <= 0) {
			pulse.set(0)

			return
		}

		const k = (posMs - seg.firstBeatMs) / seg.periodMs
		const beat = Math.floor(k)
		const sinceBeatMs = (k - beat) * seg.periodMs
		const envelope = Math.exp(-sinceBeatMs / PULSE_DECAY_MS)

		let isDownbeat = false

		if (!Number.isNaN(seg.downbeatMs)) {
			const offset = Math.round(
				(seg.firstBeatMs + beat * seg.periodMs - seg.downbeatMs) / seg.periodMs,
			)

			isDownbeat = ((offset % BAR_BEATS) + BAR_BEATS) % BAR_BEATS === 0
		}

		let densityDb: number | undefined

		if (beat >= seg.tailDensityFromBeat) {
			densityDb = seg.tailDensity[beat - seg.tailDensityFromBeat]
		} else if (beat >= 0) {
			densityDb = seg.density[beat]
		}

		const densityLevel =
			densityDb === undefined
				? DEFAULT_DENSITY_LEVEL
				: Math.min(1, Math.max(0, 1 - densityDb / DENSITY_FLOOR_DB))

		let level = isDownbeat ? DOWNBEAT_LEVEL * densityLevel : 0

		if (s.mixToMs > s.mixFromMs && posMs >= s.mixFromMs && posMs < s.mixToMs) {
			// 两首重叠程度：中间最多
			const overlap = Math.sin(
				(Math.PI * (posMs - s.mixFromMs)) / (s.mixToMs - s.mixFromMs),
			)

			level = Math.max(level, 0) + MIX_BEAT_LEVEL * overlap
		} else if (posMs >= s.fadeFromMs) {
			const span = s.fadeToMs - s.fadeFromMs
			const remain = span > 0 ? 1 - (posMs - s.fadeFromMs) / span : 0
			level *= Math.min(1, Math.max(0, remain))
		}

		pulse.set(level * envelope)
	}, false)

	const isPlaying = useIsPlaying()

	const running =
		isPlaying && enabled && grid !== null && grid.segments.length > 0

	useEffect(() => {
		frame.setActive(running)

		if (!running) pulse.set(0)

		return () => frame.setActive(false)
	}, [frame, running, pulse])

	return pulse
}
