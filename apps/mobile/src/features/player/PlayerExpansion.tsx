import { useObservable, useValue } from '@legendapp/state/react'
import {
	createContext,
	useContext,
	useMemo,
	useRef,
	type PropsWithChildren,
} from 'react'
import {
	useWindowDimensions,
	View,
	type ViewInstance,
	type ViewProps,
} from 'react-native'
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler'
import {
	cancelAnimation,
	clamp,
	useDerivedValue,
	useSharedValue,
	withSpring,
	type SharedValue,
} from 'react-native-reanimated'

import useSmoothProgress from '@/hooks/player/useSmoothProgress'

const PlaybackClockContext = createContext<ReturnType<
	typeof useSmoothProgress
> | null>(null)

// 迷你进度条和全屏滑块共用一次原生订阅和一个逐帧时钟。
export function PlaybackClock({ children }: PropsWithChildren) {
	const { position, duration, buffered } = useSmoothProgress()

	const clock = useMemo(
		() => ({ position, duration, buffered }),
		[position, duration, buffered],
	)

	return <PlaybackClockContext value={clock}>{children}</PlaybackClockContext>
}

export function usePlaybackClock() {
	const clock = useContext(PlaybackClockContext)

	if (!clock) throw new Error('Missing PlaybackClock')

	return clock
}

interface BarOrigin {
	bottom: number
	padding: number
	color: string
}

export function settlePlayer(
	progress: SharedValue<number>,
	closing: SharedValue<boolean>,
	open: boolean,
	velocity = 0,
) {
	'worklet'
	closing.value = !open
	progress.value = withSpring(open ? 1 : 0, {
		stiffness: 320,
		damping: 34,
		overshootClamping: true,
		velocity,
	})
}

function useExpansionState() {
	const contentRef = useRef<ViewInstance>(null)
	const origin$ = useObservable<BarOrigin | null>(null)
	const progress = useSharedValue(0)
	const closing = useSharedValue(false)
	const active$ = useObservable(false)
	const handleBackRef = useRef<(() => void) | null>(null)
	const scrollX = useSharedValue(0)
	const hintOffset = useSharedValue(0)
	const cover = useSharedValue({ x: 0, y: 0, size: 0 })
	const miniTitlePosition = useSharedValue({ x: 0, y: 0 })
	const title = useSharedValue({ x: 0, y: 0 })
	// 标题沿直线稍晚起步，给封面留出空间。两个标题使用同一进度。
	const titleTravel = useDerivedValue(() => progress.value ** 2)

	const titleHandoff = useDerivedValue(() =>
		clamp((progress.value - 0.55) / 0.18, 0, 1),
	)

	return useMemo(
		() => ({
			contentRef,
			origin$,
			handleBackRef,
			progress,
			closing,
			cover,
			miniTitlePosition,
			title,
			titleTravel,
			titleHandoff,
			active$,
			scrollX,
			hintOffset,
		}),
		[
			origin$,
			progress,
			closing,
			cover,
			miniTitlePosition,
			title,
			titleTravel,
			titleHandoff,
			active$,
			scrollX,
			hintOffset,
		],
	)
}

const ExpansionContext = createContext<ReturnType<
	typeof useExpansionState
> | null>(null)

export function PlayerExpansionProvider({ children }: PropsWithChildren) {
	const state = useExpansionState()

	return <ExpansionContext value={state}>{children}</ExpansionContext>
}

export function usePlayerExpansion() {
	const expansion = useContext(ExpansionContext)

	if (!expansion) throw new Error('Missing PlayerExpansionProvider')

	return expansion
}

// 只包裹标题栏、封面和播放控件。进度条与歌词保留独立手势。
export function PlayerDragArea({
	children,
	style,
	enabled = true,
}: PropsWithChildren<{ style?: ViewProps['style']; enabled?: boolean }>) {
	const { progress, closing, active$ } = usePlayerExpansion()
	const active = useValue(active$)
	const { height } = useWindowDimensions()
	const start = useSharedValue(1)
	const distance = height * 0.72

	const gesture = usePanGesture({
		enabled: enabled && active,
		activeOffsetY: 10,
		failOffsetX: [-12, 12],
		onActivate: () => {
			'worklet'
			closing.set(false)
			cancelAnimation(progress)
			start.value = progress.value
		},
		onUpdate: (event) => {
			'worklet'
			progress.set(clamp(start.value - event.translationY / distance, 0, 1))
		},
		onDeactivate: (event) => {
			'worklet'
			const velocity = -event.velocityY / distance
			settlePlayer(
				progress,
				closing,
				event.canceled || progress.value + velocity * 0.18 > 0.65,
				velocity,
			)
		},
	})

	return (
		<GestureDetector gesture={gesture}>
			<View style={style}>{children}</View>
		</GestureDetector>
	)
}
