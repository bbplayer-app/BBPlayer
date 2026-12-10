import type {
	TransitionBeats,
	TransitionEnvelope,
	TransitionInfo,
	TransitionPlan,
} from '@bbplayer/orpheus'
import { useIsPlaying } from '@bbplayer/orpheus'
import { Canvas, Line, Path, Skia, vec } from '@shopify/react-native-skia'
import { useMemo } from 'react'
import { View } from 'react-native'
import { Icon, Text } from 'react-native-paper'

import type { TransitionDeckColors } from '@/features/player/components/main/transitionDeckTheme'
import { transitionEndMs } from '@/features/player/utils/transition'

/** Spotify 风格混音波形的高度 */
export const MIX_WAVE_HEIGHT = 168
const MIX_LANE_HEIGHT = 62
const MIX_LANE_GAP = 10
const MIX_TOP = 4
const MIX_LANE_TOP_CENTER = MIX_TOP + MIX_LANE_HEIGHT / 2

const MIX_LANE_BOTTOM_CENTER =
	MIX_TOP + MIX_LANE_HEIGHT + MIX_LANE_GAP + MIX_LANE_HEIGHT / 2

const MIX_CENTER = (MIX_LANE_TOP_CENTER + MIX_LANE_BOTTOM_CENTER) / 2
const PLAYHEAD_SIZE = 34

/** 三段隔离条：左边留一条给「低 / 中 / 高」标签 */
const BAND_GUTTER = 22
const BAND_ROW_HEIGHT = 18
const BAND_ROW_GAP = 4
const BAND_BLOCK_TOP = MIX_TOP + MIX_LANE_HEIGHT * 2 + MIX_LANE_GAP + 10
const BAND_BLOCK_HEIGHT = BAND_ROW_HEIGHT * 3 + BAND_ROW_GAP * 2
const BAND_NAMES = ['低', '中', '高'] as const
const BAND_CAPTION_TOP = BAND_BLOCK_TOP + BAND_BLOCK_HEIGHT + 6
const MIX_BANDS_WAVE_HEIGHT = BAND_CAPTION_TOP + 24

/** 换低音交叉时长，和原生 BASS_SWAP_RAMP_US 一致 */
const BASS_SWAP_RAMP_MS = 60

/** 三段隔离下上一首中频在换低音后收掉的比例，和原生 OUT_MID_SHARE 一致 */
const OUT_MID_SHARE = 0.6

/** 回声收尾时原声收掉的时长 = 回声间隔 / 这个数，和原生一致 */
const ECHO_DRY_FADE_DIVISOR = 25

/** 回声返回时的干湿比，和原生 EchoOut.WET 一致 */
const ECHO_WET = 0.8

/** 调试包络图两条轨道的高度 */
const ENVELOPE_LANE_HEIGHT = 58
const ENVELOPE_LANE_GAP = 8

export const ENVELOPE_CHART_HEIGHT =
	ENVELOPE_LANE_HEIGHT * 2 + ENVELOPE_LANE_GAP

/** 图上过渡前后各留出的时间 */
const PAD_BEFORE_MS = 6000
const PAD_AFTER_MS = 4000

/** 纵轴范围（dB） */
const FLOOR_DB = -50

function chartRange(plan: TransitionPlan): [number, number] {
	const transitionLength = transitionEndMs(plan) - plan.cutMs

	const lastSound = Math.max(
		transitionLength,
		plan.inOffsetMs + Math.max(plan.inFadeMs, 1500),
	)

	return [-PAD_BEFORE_MS, lastSound + PAD_AFTER_MS]
}

/** 混音波形把镜头拉近到过渡附近，前后留白比调试图少 */
function mixRange(plan: TransitionPlan): [number, number] {
	const transitionLength = transitionEndMs(plan) - plan.cutMs

	const lastSound = Math.max(
		transitionLength,
		plan.inOffsetMs + Math.max(plan.inFadeMs, 1500),
	)

	return [-Math.min(5000, Math.max(3200, lastSound * 0.6)), lastSound + 2600]
}

/** 上一首的媒体时间换算到图上时间（0 是切点） */
function outgoingChartTime(plan: TransitionPlan, mediaMs: number) {
	const speed = plan.auxSpeed ?? 1

	return mediaMs <= plan.cutMs
		? mediaMs - plan.cutMs
		: (mediaMs - plan.cutMs) / speed
}

function outgoingGain(plan: TransitionPlan, t: number) {
	if (t < plan.outHoldMs) return 1

	if (plan.outFadeMs <= 0) return 0
	const x = (t - plan.outHoldMs) / plan.outFadeMs

	return x >= 1 ? 0 : Math.cos((x * Math.PI) / 2)
}

function incomingGain(plan: TransitionPlan, t: number) {
	if (t < plan.inOffsetMs) return 0

	if (plan.inFadeMs <= 0) return 1
	const x = (t - plan.inOffsetMs) / plan.inFadeMs

	return x >= 1 ? 1 : Math.sin((x * Math.PI) / 2)
}

/** 回声返回的增益；不是回声收尾时为 null */
function echoWetGain(plan: TransitionPlan, t: number) {
	if (plan.mode !== 'echo_out' || !plan.echoDelayMs) return null

	if (t < plan.outHoldMs) return 1

	const f = t - plan.outHoldMs

	if (f >= plan.outFadeMs) return 0

	return Math.cos((f / plan.outFadeMs) * (Math.PI / 2))
}

/** 回声收尾时上一首的原声：保持结束后的二三十毫秒里很快收掉，只剩回声 */
function outgoingDryGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)

	if (t < plan.outHoldMs) return 1

	const len = Math.max(1, (plan.echoDelayMs ?? 0) / ECHO_DRY_FADE_DIVISOR)
	const f = t - plan.outHoldMs

	if (f >= len) return 0

	return Math.cos((f / len) * (Math.PI / 2))
}

/** 上一首实际听到的增益：回声收尾时是原声加上回声 */
function outgoingAudibleGain(plan: TransitionPlan, t: number) {
	const echo = echoWetGain(plan, t)

	if (echo === null) return outgoingGain(plan, t)

	return Math.min(1, outgoingDryGain(plan, t) + echo * ECHO_WET)
}

/** 对拍混音里有换低音才走原生三段隔离（BandIsolator） */
export function bandsIsolated(plan: TransitionPlan) {
	return plan.mode === 'beat_mix' && plan.bassSwapMs !== null
}

/** [from] 到 [to] 之间 0 到 1 的等功率推子，和原生 TransitionShape.smoothRamp 一致 */
function smoothRamp(t: number, from: number, to: number) {
	if (t <= from) return 0

	if (to <= from || t >= to) return 1

	return Math.sin((Math.PI / 2) * ((t - from) / (to - from)))
}

/** 上一首的低音增益：换低音那拍前后各 30ms 从 1 降到 0 */
function outgoingLow(plan: TransitionPlan, t: number) {
	if (plan.bassSwapMs === null) return 1
	const start = outgoingChartTime(plan, plan.bassSwapMs) - BASS_SWAP_RAMP_MS / 2

	if (t <= start) return 1

	if (t >= start + BASS_SWAP_RAMP_MS) return 0

	return 1 - (t - start) / BASS_SWAP_RAMP_MS
}

/**
 * 三段隔离下每个 deck 的低 / 中 / 高增益（已乘上整体淡入淡出）。
 *
 * 原生里下一首高频一进来就在，中频推到换低音才满，低音等换低音那拍才放；
 * 上一首反过来：低音先交出去，中频在淡出前半段收掉，高频跟着整体淡出走到最后。
 */
function bandLevels(plan: TransitionPlan, side: 'out' | 'in') {
	const master =
		side === 'out'
			? (t: number) => outgoingGain(plan, t)
			: (t: number) => incomingGain(plan, t)

	const swap =
		plan.bassSwapMs === null ? 0 : outgoingChartTime(plan, plan.bassSwapMs)

	const swapStart = swap - BASS_SWAP_RAMP_MS / 2
	const swapEnd = swap + BASS_SWAP_RAMP_MS / 2
	const end = plan.outHoldMs + plan.outFadeMs
	const midOutDone = swapEnd + Math.max(1, (end - swapEnd) * OUT_MID_SHARE)

	return (t: number): [number, number, number] => {
		const m = master(t)
		const low = side === 'out' ? outgoingLow(plan, t) : 1 - outgoingLow(plan, t)

		const mid =
			side === 'out'
				? 1 - smoothRamp(t, swapEnd, midOutDone)
				: smoothRamp(t, plan.inOffsetMs, swapStart)

		return [m * low, m * mid, m]
	}
}

function diamond(cx: number, cy: number, r: number) {
	return Skia.PathBuilder.Make()
		.moveTo(cx, cy - r)
		.lineTo(cx + r, cy)
		.lineTo(cx, cy + r)
		.lineTo(cx - r, cy)
		.close()
		.build()
}

/**
 * 响度包络画成一排竖条。步长比像素还密时按像素抽点，
 * 否则几千个点会堆成一块实心矩形，也白白拖慢绘制。
 */
function mixBars(
	envelope: TransitionEnvelope | null | undefined,
	toChart: (mediaMs: number) => number,
	centerY: number,
	width: number,
	range: [number, number],
) {
	const builder = Skia.PathBuilder.Make()

	if (!envelope || envelope.db.length === 0) return null

	const span = range[1] - range[0]
	const toX = (t: number) => ((t - range[0]) / span) * width
	let lastX = Number.NEGATIVE_INFINITY

	for (let i = 0; i < envelope.db.length; i++) {
		const t = toChart(envelope.startMs + i * envelope.stepMs)

		if (t < range[0] || t > range[1]) continue
		const x = toX(t)

		if (x - lastX < 2.2) continue
		lastX = x

		const db = Math.max(FLOOR_DB, envelope.db[i])
		const amp = Math.max(0, Math.min(1, (db - FLOOR_DB) / -FLOOR_DB))
		const h = Math.max(1.5, amp ** 0.75 * MIX_LANE_HEIGHT * 0.88)

		builder.moveTo(x, centerY - h / 2)
		builder.lineTo(x, centerY + h / 2)
	}

	return builder.build()
}

/**
 * 增益曲线在两条轨道之间穿插：上一首从上线滑到下线，下一首反过来，
 * 交叉点就是两首音量相等的时候。
 */
function mixCurvePath(
	width: number,
	range: [number, number],
	gain: (t: number) => number,
	toY: (g: number) => number,
) {
	const builder = Skia.PathBuilder.Make()
	const span = range[1] - range[0]
	const step = Math.max(12, span / 160)
	let started = false

	for (let t = range[0]; t <= range[1] + step; t += step) {
		const at = Math.min(t, range[1])
		const x = ((at - range[0]) / span) * width
		const y = toY(gain(at))

		if (!started) {
			builder.moveTo(x, y)
			started = true
		} else {
			builder.lineTo(x, y)
		}

		if (at >= range[1]) break
	}

	return builder.build()
}

function mixCaption(plan: TransitionPlan, beatPeriodMs: number | undefined) {
	if (plan.mode === 'echo_out' && plan.echoDelayMs) {
		const back = plan.echoBackMs
			? ` · 退 ${(plan.echoBackMs / 1000).toFixed(1)}s 避开人声`
			: ''

		return `回声 ${(plan.echoDelayMs / 1000).toFixed(2)}s${back}`
	}

	if (plan.mixBeats && plan.mixBeats > 0) {
		const swap =
			plan.bassSwapMs !== null && beatPeriodMs && beatPeriodMs > 0
				? ` · 第 ${Math.max(
						1,
						Math.round((plan.bassSwapMs - plan.cutMs) / beatPeriodMs) + 1,
					)} 拍换低音`
				: ''

		return `${plan.mixBeats} 拍交接${swap}`
	}

	const overlap = Math.max(
		0,
		plan.outHoldMs + plan.outFadeMs - Math.max(0, plan.inOffsetMs),
	)

	return overlap > 0 ? `重叠 ${(overlap / 1000).toFixed(1)}s` : '首尾相接'
}

/**
 * 播放页的混音波形：上下两条响度轨道、两条交叉增益曲线、切点和换低音标记，
 * 中间的圆钮跟随播放进度，和 Spotify 的 DJ 混音台一致。
 */
export function TransitionMixWave({
	info,
	plan,
	playheadMs,
	width,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	/** 图上时间，不在图上时为 null */
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
}) {
	const isPlaying = useIsPlaying()
	const range = useMemo(() => mixRange(plan), [plan])
	const isolated = bandsIsolated(plan)
	const height = isolated ? MIX_BANDS_WAVE_HEIGHT : MIX_WAVE_HEIGHT
	const plotLeft = isolated ? BAND_GUTTER : 0
	const plotWidth = width - plotLeft

	const drawing = useMemo(() => {
		const span = range[1] - range[0]
		const toX = (t: number) => plotLeft + ((t - range[0]) / span) * plotWidth

		return {
			toX,
			topBars: mixBars(
				info.tail,
				(ms) => outgoingChartTime(plan, ms),
				MIX_LANE_TOP_CENTER,
				plotWidth,
				range,
			),
			bottomBars: mixBars(
				info.head,
				(ms) => plan.inOffsetMs + (ms - plan.inStartMs),
				MIX_LANE_BOTTOM_CENTER,
				plotWidth,
				range,
			),
			outgoingCurve: mixCurvePath(
				plotWidth,
				range,
				(t) => outgoingDryGain(plan, t),
				(g) =>
					MIX_LANE_TOP_CENTER +
					(1 - g) * (MIX_LANE_BOTTOM_CENTER - MIX_LANE_TOP_CENTER),
			),
			echoCurve:
				plan.mode === 'echo_out'
					? mixCurvePath(
							plotWidth,
							range,
							(t) => (echoWetGain(plan, t) ?? 0) * ECHO_WET,
							(g) =>
								MIX_LANE_TOP_CENTER +
								(1 - g) * (MIX_LANE_BOTTOM_CENTER - MIX_LANE_TOP_CENTER),
						)
					: null,
			incomingCurve: mixCurvePath(
				plotWidth,
				range,
				(t) => incomingGain(plan, t),
				(g) =>
					MIX_LANE_BOTTOM_CENTER -
					g * (MIX_LANE_BOTTOM_CENTER - MIX_LANE_TOP_CENTER),
			),
			cutX: toX(0),
			bassSwapX:
				plan.bassSwapMs !== null
					? toX(outgoingChartTime(plan, plan.bassSwapMs))
					: null,
			bands: isolated
				? ([0, 1, 2] as const).map((band) => {
						const top = band * (BAND_ROW_HEIGHT + BAND_ROW_GAP)
						const outLevels = bandLevels(plan, 'out')
						const inLevels = bandLevels(plan, 'in')

						const toY = (g: number) =>
							top + BAND_ROW_HEIGHT - 1.5 - g * (BAND_ROW_HEIGHT - 3)

						return {
							index: band,
							top,
							outgoing: mixCurvePath(
								plotWidth,
								range,
								(t) => outLevels(t)[band],
								toY,
							),
							incoming: mixCurvePath(
								plotWidth,
								range,
								(t) => inLevels(t)[band],
								toY,
							),
						}
					})
				: [],
		}
	}, [info.head, info.tail, isolated, plan, plotLeft, plotWidth, range])

	const playheadX = playheadMs !== null ? drawing.toX(playheadMs) : null

	const playheadVisible =
		playheadX !== null && playheadX >= 0 && playheadX <= width

	return (
		<View style={{ width, height }}>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: MIX_TOP,
					height: MIX_LANE_HEIGHT,
					borderRadius: 14,
					backgroundColor: deck.lane,
					borderWidth: 1,
					borderColor: deck.laneBorder,
				}}
			/>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: MIX_TOP + MIX_LANE_HEIGHT + MIX_LANE_GAP,
					height: MIX_LANE_HEIGHT,
					borderRadius: 14,
					backgroundColor: deck.lane,
					borderWidth: 1,
					borderColor: deck.laneBorder,
				}}
			/>
			<Canvas
				style={{
					position: 'absolute',
					left: plotLeft,
					top: 0,
					width: plotWidth,
					height: MIX_WAVE_HEIGHT,
				}}
			>
				{drawing.topBars && (
					<Path
						path={drawing.topBars}
						color={deck.wave}
						opacity={0.5}
						strokeWidth={2}
						strokeCap='round'
						style='stroke'
					/>
				)}
				{drawing.bottomBars && (
					<Path
						path={drawing.bottomBars}
						color={deck.wave}
						opacity={0.5}
						strokeWidth={2}
						strokeCap='round'
						style='stroke'
					/>
				)}
				<Line
					p1={vec(drawing.cutX - plotLeft, MIX_TOP)}
					p2={vec(
						drawing.cutX - plotLeft,
						MIX_TOP + MIX_LANE_HEIGHT * 2 + MIX_LANE_GAP,
					)}
					color='#FFFFFF'
					opacity={0.18}
					strokeWidth={1}
				/>
				<Path
					path={drawing.outgoingCurve}
					color={deck.outgoing}
					opacity={0.2}
					strokeWidth={6}
					strokeCap='round'
					style='stroke'
				/>
				<Path
					path={drawing.incomingCurve}
					color={deck.incoming}
					opacity={0.2}
					strokeWidth={6}
					strokeCap='round'
					style='stroke'
				/>
				<Path
					path={drawing.outgoingCurve}
					color={deck.outgoing}
					strokeWidth={1.8}
					strokeCap='round'
					strokeJoin='round'
					style='stroke'
				/>
				{drawing.echoCurve && (
					<Path
						path={drawing.echoCurve}
						color={deck.outgoing}
						opacity={0.45}
						strokeWidth={1.2}
						strokeCap='round'
						strokeJoin='round'
						style='stroke'
					/>
				)}
				<Path
					path={drawing.incomingCurve}
					color={deck.incoming}
					strokeWidth={1.8}
					strokeCap='round'
					strokeJoin='round'
					style='stroke'
				/>
				{drawing.bassSwapX !== null &&
					drawing.bassSwapX >= plotLeft &&
					drawing.bassSwapX <= width && (
						<Path
							path={diamond(drawing.bassSwapX - plotLeft, MIX_CENTER, 4.5)}
							color={deck.accent}
						/>
					)}
			</Canvas>
			{isolated &&
				drawing.bands.map((row) => (
					<View
						key={`band-row-${row.index}`}
						style={{
							position: 'absolute',
							left: plotLeft,
							right: 0,
							top: BAND_BLOCK_TOP + row.top,
							height: BAND_ROW_HEIGHT,
							borderRadius: 6,
							backgroundColor: deck.lane,
							borderWidth: 1,
							borderColor: deck.laneBorder,
						}}
					/>
				))}
			{isolated &&
				drawing.bands.map((row) => (
					<View
						key={`band-label-${row.index}`}
						pointerEvents='none'
						style={{
							position: 'absolute',
							left: 0,
							width: BAND_GUTTER - 6,
							top: BAND_BLOCK_TOP + row.top,
							height: BAND_ROW_HEIGHT,
							justifyContent: 'center',
						}}
					>
						<Text
							style={{
								fontSize: 10,
								color: deck.muted,
								textAlign: 'right',
							}}
						>
							{BAND_NAMES[row.index]}
						</Text>
					</View>
				))}
			{isolated && (
				<Canvas
					style={{
						position: 'absolute',
						left: plotLeft,
						top: BAND_BLOCK_TOP,
						width: plotWidth,
						height: BAND_BLOCK_HEIGHT,
					}}
				>
					{drawing.bands.map((row) => (
						<Line
							key={`band-base-${row.index}`}
							p1={vec(0, row.top + BAND_ROW_HEIGHT - 1)}
							p2={vec(plotWidth, row.top + BAND_ROW_HEIGHT - 1)}
							color={deck.wave}
							opacity={0.08}
							strokeWidth={1}
						/>
					))}
					<Line
						p1={vec(drawing.cutX - plotLeft, 0)}
						p2={vec(drawing.cutX - plotLeft, BAND_BLOCK_HEIGHT)}
						color='#FFFFFF'
						opacity={0.12}
						strokeWidth={1}
					/>
					{drawing.bassSwapX !== null && drawing.bassSwapX >= plotLeft && (
						<Line
							p1={vec(drawing.bassSwapX - plotLeft, 0)}
							p2={vec(drawing.bassSwapX - plotLeft, BAND_BLOCK_HEIGHT)}
							color={deck.accent}
							opacity={0.35}
							strokeWidth={1}
						/>
					)}
					{drawing.bands.map((row) => (
						<Path
							key={`band-out-${row.index}`}
							path={row.outgoing}
							color={deck.outgoing}
							opacity={0.18}
							strokeWidth={5}
							strokeCap='round'
							style='stroke'
						/>
					))}
					{drawing.bands.map((row) => (
						<Path
							key={`band-in-${row.index}`}
							path={row.incoming}
							color={deck.incoming}
							opacity={0.18}
							strokeWidth={5}
							strokeCap='round'
							style='stroke'
						/>
					))}
					{drawing.bands.map((row) => (
						<Path
							key={`band-out-line-${row.index}`}
							path={row.outgoing}
							color={deck.outgoing}
							strokeWidth={1.6}
							strokeCap='round'
							strokeJoin='round'
							style='stroke'
						/>
					))}
					{drawing.bands.map((row) => (
						<Path
							key={`band-in-line-${row.index}`}
							path={row.incoming}
							color={deck.incoming}
							strokeWidth={1.6}
							strokeCap='round'
							strokeJoin='round'
							style='stroke'
						/>
					))}
				</Canvas>
			)}
			{playheadVisible && (
				<View
					pointerEvents='none'
					style={{
						position: 'absolute',
						left: playheadX - PLAYHEAD_SIZE / 2,
						top: MIX_CENTER - PLAYHEAD_SIZE / 2,
						width: PLAYHEAD_SIZE,
						height: PLAYHEAD_SIZE,
						borderRadius: PLAYHEAD_SIZE / 2,
						backgroundColor: deck.playhead,
						borderWidth: 1,
						borderColor: 'rgba(255, 255, 255, 0.24)',
						alignItems: 'center',
						justifyContent: 'center',
					}}
				>
					<Icon
						source={isPlaying ? 'pause' : 'play'}
						size={16}
						color='#FFFFFF'
					/>
				</View>
			)}
			<View
				pointerEvents='none'
				style={{
					position: 'absolute',
					left: plotLeft,
					right: 0,
					...(isolated ? { top: BAND_CAPTION_TOP } : { bottom: 1 }),
					alignItems: 'center',
				}}
			>
				<View
					style={{
						paddingHorizontal: 10,
						paddingVertical: 3,
						borderRadius: 999,
						backgroundColor: 'rgba(12, 12, 12, 0.72)',
						borderWidth: 1,
						borderColor: deck.divider,
					}}
				>
					<Text
						variant='labelSmall'
						style={{ color: deck.text }}
					>
						{mixCaption(plan, info.tailBeats?.periodMs)}
					</Text>
				</View>
			</View>
		</View>
	)
}

interface EnvelopeLane {
	toChart: (mediaMs: number) => number
	gain: (chartMs: number) => number
	envelope: TransitionEnvelope | null | undefined
	beats: TransitionBeats | null | undefined
}

function outgoingLane(
	plan: TransitionPlan,
	info: TransitionInfo,
): EnvelopeLane {
	return {
		toChart: (ms) => outgoingChartTime(plan, ms),
		gain: (t) => outgoingAudibleGain(plan, t),
		envelope: info.tail,
		beats: info.tailBeats,
	}
}

function incomingLane(
	plan: TransitionPlan,
	info: TransitionInfo,
): EnvelopeLane {
	return {
		toChart: (ms) => plan.inOffsetMs + (ms - plan.inStartMs),
		gain: (t) => incomingGain(plan, t),
		envelope: info.head,
		beats: info.headBeats,
	}
}

function envelopePaths(
	lane: EnvelopeLane,
	x: (t: number) => number,
	y: (db: number) => number,
	range: [number, number],
) {
	const raw = Skia.PathBuilder.Make()
	const audible = Skia.PathBuilder.Make()
	const env = lane.envelope

	if (!env) return { raw: raw.build(), audible: audible.build() }
	const base = y(FLOOR_DB)
	let started = false
	let lastX = 0

	for (let i = 0; i < env.db.length; i++) {
		const t = lane.toChart(env.startMs + i * env.stepMs)

		if (t < range[0] || t > range[1]) continue
		const db = Math.max(FLOOR_DB, env.db[i])
		const g = lane.gain(t)

		const gainDb =
			g <= 0 ? FLOOR_DB : Math.max(FLOOR_DB, db + 20 * Math.log10(g))

		const px = x(t)

		if (!started) {
			raw.moveTo(px, base)
			audible.moveTo(px, base)
			started = true
		}

		raw.lineTo(px, y(db))
		audible.lineTo(px, y(gainDb))
		lastX = px
	}

	if (started) {
		raw.lineTo(lastX, base)
		raw.close()
		audible.lineTo(lastX, base)
		audible.close()
	}

	return { raw: raw.build(), audible: audible.build() }
}

function beatTicks(lane: EnvelopeLane, range: [number, number]) {
	const b = lane.beats

	if (!b || b.periodMs <= 0) return []
	const ticks: { t: number; bar: boolean }[] = []

	for (let i = 0; i < b.count; i++) {
		const ms = b.firstBeatMs + i * b.periodMs
		const t = lane.toChart(ms)

		if (t < range[0] || t > range[1]) continue

		const bar =
			b.downbeatMs !== null &&
			((Math.round((ms - b.downbeatMs) / b.periodMs) % 4) + 4) % 4 === 0

		ticks.push({ t, bar })
	}

	return ticks
}

/**
 * 调试图：淡色是原始响度，实色是乘上音量曲线后的响度；
 * 竖线是拍点和小节线，菱形是换低音的位置。
 */
export function TransitionEnvelopeChart({
	info,
	plan,
	playheadMs,
	width,
	deck,
}: {
	info: TransitionInfo
	plan: TransitionPlan
	/** 图上时间，不在图上时为 null */
	playheadMs: number | null
	width: number
	deck: TransitionDeckColors
}) {
	const height = ENVELOPE_CHART_HEIGHT
	const range = useMemo(() => chartRange(plan), [plan])

	const drawing = useMemo(() => {
		const x = (t: number) => ((t - range[0]) / (range[1] - range[0])) * width

		const lanes = [outgoingLane(plan, info), incomingLane(plan, info)].map(
			(lane, index) => {
				const top = index * (ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP)

				const y = (db: number) =>
					top +
					ENVELOPE_LANE_HEIGHT *
						(Math.max(FLOOR_DB, Math.min(0, db)) / FLOOR_DB)

				return {
					name: index === 0 ? 'out' : 'in',
					top,
					...envelopePaths(lane, x, y, range),
					ticks: beatTicks(lane, range).map((tick) => ({
						...tick,
						x: x(tick.t),
					})),
				}
			},
		)

		const bassSwap =
			plan.bassSwapMs !== null
				? x(outgoingChartTime(plan, plan.bassSwapMs))
				: null

		return { x, lanes, bassSwap }
	}, [width, plan, info, range])

	return (
		<View style={{ width, height }}>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: 0,
					height: ENVELOPE_LANE_HEIGHT,
					borderRadius: 12,
					backgroundColor: deck.lane,
					borderWidth: 1,
					borderColor: deck.laneBorder,
				}}
			/>
			<View
				style={{
					position: 'absolute',
					left: 0,
					right: 0,
					top: ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP,
					height: ENVELOPE_LANE_HEIGHT,
					borderRadius: 12,
					backgroundColor: deck.lane,
					borderWidth: 1,
					borderColor: deck.laneBorder,
				}}
			/>
			<Canvas style={{ width, height }}>
				{drawing.lanes.map((lane) => {
					const color = lane.name === 'out' ? deck.outgoing : deck.incoming

					return [
						...lane.ticks.map((tick) => (
							<Line
								key={`${lane.name}-tick-${tick.t}`}
								p1={vec(
									tick.x,
									lane.top + (tick.bar ? 0 : ENVELOPE_LANE_HEIGHT * 0.6),
								)}
								p2={vec(tick.x, lane.top + ENVELOPE_LANE_HEIGHT)}
								color={deck.wave}
								opacity={0.22}
								strokeWidth={tick.bar ? 1.5 : 1}
							/>
						)),
						<Path
							key={`${lane.name}-raw`}
							path={lane.raw}
							color={color}
							opacity={0.2}
						/>,
						<Path
							key={`${lane.name}-audible`}
							path={lane.audible}
							color={color}
							opacity={0.75}
						/>,
					]
				})}
				{drawing.bassSwap !== null && (
					<Path
						path={diamond(
							drawing.bassSwap,
							ENVELOPE_LANE_HEIGHT + ENVELOPE_LANE_GAP / 2,
							5,
						)}
						color={deck.accent}
					/>
				)}
				{playheadMs !== null &&
					playheadMs >= range[0] &&
					playheadMs <= range[1] && (
						<Line
							p1={vec(drawing.x(playheadMs), 0)}
							p2={vec(drawing.x(playheadMs), height)}
							color={deck.text}
							strokeWidth={1.5}
						/>
					)}
			</Canvas>
		</View>
	)
}
