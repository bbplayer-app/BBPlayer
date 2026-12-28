import {
	createContext,
	useContext,
	useMemo,
	useRef,
	useState,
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
	useAnimatedReaction,
	useDerivedValue,
	withTiming,
	useSharedValue,
	withSpring,
	type SharedValue,
} from 'react-native-reanimated'

interface BarOrigin {
	bottom: number
	padding: number
	left: number
	right: number
	height: number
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
	const [origin, setOrigin] = useState<BarOrigin | null>(null)
	const progress = useSharedValue(0)
	const closing = useSharedValue(false)
	// 播放条直接跟手。全屏内容首次布局完成后再淡入，避免首次加载阻塞拖动。
	const mounted = useSharedValue(false)
	const coverReady = useSharedValue(false)

	const reveal = useDerivedValue(() =>
		mounted.value ? withTiming(1, { duration: 180 }) : 0,
	)

	const coverOpacity = useDerivedValue(() =>
		coverReady.value ? withTiming(1, { duration: 120 }) : 0,
	)

	const handoff = useDerivedValue(
		() =>
			reveal.value *
			coverOpacity.value *
			clamp((progress.value - 0.995) / 0.005, 0, 1),
	)

	const cover = useSharedValue({ x: 0, y: 0, size: 0 })
	const { height } = useWindowDimensions()
	const title = useSharedValue({ x: 0, y: 0, width: 0 })

	const titleY = useDerivedValue(() =>
		withTiming(title.value.y || height * 0.56, { duration: 140 }),
	)

	// 标题沿直线稍晚起步，给封面留出空间。两个标题使用同一进度。
	const titleTravel = useDerivedValue(() => progress.value ** 2)

	const titleHandoff = useDerivedValue(() =>
		clamp((progress.value - 0.55) / 0.18, 0, 1),
	)

	// 全屏布局和展开动画都完成后，才把同一位置的标题交还给可点击的原件。
	const showPlayerTitle = useSharedValue(false)

	useAnimatedReaction(
		() => ({
			expanded: progress.value === 1 && reveal.value === 1,
			aligned:
				title.value.width > 0 && Math.abs(titleY.value - title.value.y) < 0.5,
		}),
		({ expanded, aligned }) => {
			// 点击标题展开多行也会改变布局，交接后只在播放器收起时切回。
			if (!expanded || aligned) showPlayerTitle.set(expanded)
		},
	)

	return useMemo(
		() => ({
			contentRef,
			origin,
			setOrigin,
			progress,
			closing,
			cover,
			title,
			titleY,
			titleTravel,
			titleHandoff,
			showPlayerTitle,
			mounted,
			coverReady,
			reveal,
			handoff,
		}),
		[
			origin,
			progress,
			closing,
			cover,
			title,
			titleY,
			titleTravel,
			titleHandoff,
			showPlayerTitle,
			mounted,
			coverReady,
			reveal,
			handoff,
		],
	)
}

const ExpansionContext = createContext<ReturnType<
	typeof useExpansionState
> | null>(null)

export function PlayerContainer({ children }: PropsWithChildren) {
	const state = useExpansionState()

	return <ExpansionContext value={state}>{children}</ExpansionContext>
}

export function usePlayerExpansion() {
	const expansion = useContext(ExpansionContext)

	if (!expansion) throw new Error('Missing PlayerContainer')

	return expansion
}

// 只包裹标题栏、封面和播放控件。进度条与歌词保留独立手势。
export function PlayerDragArea({
	children,
	style,
	enabled = true,
}: PropsWithChildren<{ style?: ViewProps['style']; enabled?: boolean }>) {
	const { progress, closing, origin } = usePlayerExpansion()
	const { height } = useWindowDimensions()
	const start = useSharedValue(1)
	const distance = height * 0.72

	const gesture = usePanGesture({
		enabled: enabled && !!origin,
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
