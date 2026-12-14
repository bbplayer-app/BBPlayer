import { useValue } from '@legendapp/state/react'
import { Image } from 'expo-image'
import {
	createContext,
	useContext,
	useMemo,
	useRef,
	type PropsWithChildren,
} from 'react'
import { StyleSheet, View, type ViewInstance } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import Animated, {
	Easing,
	interpolate,
	useAnimatedStyle,
	useReducedMotion,
	useSharedValue,
	withDelay,
	withTiming,
} from 'react-native-reanimated'

import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import { playbackContextStore$ } from '@/hooks/stores/playbackContextStore'
import useAppStore from '@/hooks/stores/useAppStore'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { resolveBilibiliImageUrl, resolveTrackCover } from '@/utils/imageUrl'

type Frame = { left: number; top: number; width: number; height: number }

const emptyFrame: Frame = { left: 0, top: 0, width: 0, height: 0 }
const timing = { duration: 360, easing: Easing.inOut(Easing.cubic) }

function useTransitionState() {
	const mini = useSharedValue(emptyFrame)
	const artwork = useSharedValue(emptyFrame)
	const metadata = useSharedValue(emptyFrame)
	const header = useSharedValue(emptyFrame)
	const expansion = useSharedValue(1)
	const lyrics = useSharedValue(0)
	const opening = useSharedValue(false)
	const reduced = useReducedMotion()
	const { isTwoPane } = useResponsiveLayout()
	const plain = useAppStore((state) => state.settings.pureWhiteBackground)
	const mode = useValue(playbackContextStore$.context.mode)
	const enabled = !reduced && !isTwoPane && !plain && mode !== 'podcast'

	return useMemo(
		() => ({
			mini,
			artwork,
			metadata,
			header,
			expansion,
			lyrics,
			opening,
			enabled,
		}),
		[mini, artwork, metadata, header, expansion, lyrics, opening, enabled],
	)
}

const TransitionContext = createContext<ReturnType<
	typeof useTransitionState
> | null>(null)

export function usePlayerTransition() {
	const state = useContext(TransitionContext)

	if (!state) throw new Error('Missing PlayerTransitionProvider')

	return state
}

export function PlayerTransitionProvider({ children }: PropsWithChildren) {
	const state = useTransitionState()

	return (
		<TransitionContext value={state}>
			{children}
			{state.enabled && <MovingTrack />}
		</TransitionContext>
	)
}

export function useMiniPlayerTransition() {
	const ref = useRef<ViewInstance>(null)

	const { mini, artwork, metadata, expansion, opening, enabled } =
		usePlayerTransition()

	function open(navigate: () => void) {
		if (!enabled || !ref.current) {
			navigate()

			return
		}

		ref.current.measureInWindow((left, top, width, height) => {
			mini.set({ left, top, width, height })
			artwork.set(emptyFrame)
			metadata.set(emptyFrame)
			opening.set(width > 0)
			expansion.set(width > 0 ? 0 : 1)
			navigate()
		})
	}

	return { ref, open }
}

export function usePlayerAnchor(kind: 'header' | 'artwork' | 'metadata') {
	const ref = useRef<ViewInstance>(null)
	const state = usePlayerTransition()
	const { expansion, lyrics, opening, enabled } = state
	const frame = state[kind]

	function measure() {
		ref.current?.measureInWindow((left, top, width, height) => {
			if (!enabled || width <= 0 || height <= 0) return
			frame.set({ left, top, width, height })

			if (kind === 'artwork' && opening.get()) {
				opening.set(false)
				expansion.set(withDelay(100, withTiming(1, timing)))
			}
		})
	}

	const visibility = useAnimatedStyle(() => {
		if (!enabled) return { opacity: 1 }

		return { opacity: expansion.get() === 1 && lyrics.get() === 0 ? 1 : 0 }
	})

	return { ref, measure, visibility }
}

export function useClosePlayerTransition() {
	const { expansion, mini, enabled, opening } = usePlayerTransition()

	return () => {
		opening.set(false)

		if (enabled && mini.get().width > 0) {
			expansion.set(
				withTiming(0, timing, (finished) => {
					if (finished) {
						mini.set(emptyFrame)
						expansion.set(1)
					}
				}),
			)
		}
	}
}

function position(start: Frame, end: Frame, amount: number) {
	'worklet'

	return {
		left: start.left + (end.left - start.left) * amount,
		top: start.top + (end.top - start.top) * amount,
		width: start.width + (end.width - start.width) * amount,
		height: start.height + (end.height - start.height) * amount,
	}
}

function MovingTrack() {
	const { mini, artwork, metadata, header, expansion, lyrics } =
		usePlayerTransition()

	const track = useCurrentTrack()
	const { colors } = useTheme()

	const coverStyle = useAnimatedStyle(() => {
		const progress = expansion.get()
		const slide = lyrics.get()
		const start = mini.get()
		const full = artwork.get()
		const end = header.get()
		const target = { left: end.left, top: end.top, width: 40, height: 40 }

		const rect =
			slide > 0
				? position(full, target, slide)
				: position({ ...start, width: 48, height: 48 }, full, progress)

		return {
			...rect,
			borderRadius: rect.width / 2,
			opacity:
				slide > 0
					? Number(full.width > 0 && end.width > 0)
					: Number(progress < 1 && start.width > 0),
		}
	})

	const textStyle = useAnimatedStyle(() => {
		const progress = expansion.get()
		const slide = lyrics.get()
		const start = mini.get()
		const full = metadata.get()
		const end = header.get()
		const source = { ...start, left: start.left + 60, width: start.width - 68 }
		const target = { ...end, left: end.left + 50, width: end.width - 50 }

		const rect =
			slide > 0
				? position(full, target, slide)
				: position(source, full, progress)

		const scale = interpolate(progress - slide, [0, 1], [0.72, 1])
		const cover = artwork.get()
		const bottom = cover.top + cover.height
		const gap = 56 * Math.sin(Math.PI * (slide > 0 ? slide : progress))

		const top =
			slide > 0
				? rect.top
				: source.top + (Math.max(full.top, bottom) - source.top) * progress

		return {
			...rect,
			top: top + gap,
			width: Math.max(0, rect.width / scale),
			opacity:
				slide > 0
					? Number(full.width > 0 && end.width > 0)
					: Number(progress < 1 && start.width > 0 && full.width > 0),
			transform: [{ scale }],
		}
	})

	if (!track) return null

	const uri = resolveBilibiliImageUrl(
		resolveTrackCover(track.uniqueKey, track.coverUrl),
	)

	return (
		<View
			pointerEvents='none'
			style={StyleSheet.absoluteFill}
			accessibilityElementsHidden
			importantForAccessibility='no-hide-descendants'
		>
			<Animated.View
				style={[
					styles.artwork,
					{ backgroundColor: colors.surfaceVariant },
					coverStyle,
				]}
			>
				{uri ? (
					<Image
						source={uri}
						style={StyleSheet.absoluteFill}
						recyclingKey={track.uniqueKey}
					/>
				) : (
					<Text>{track.title.charAt(0)}</Text>
				)}
			</Animated.View>
			<Animated.View style={[styles.metadata, textStyle]}>
				<Text
					numberOfLines={1}
					variant='titleLarge'
					style={styles.title}
				>
					{track.title}
				</Text>
				{track.artist?.name && (
					<Text
						numberOfLines={1}
						variant='bodyMedium'
						style={{ color: colors.onSurfaceVariant }}
					>
						{track.artist.name}
					</Text>
				)}
			</Animated.View>
		</View>
	)
}

const styles = StyleSheet.create({
	artwork: {
		position: 'absolute',
		overflow: 'hidden',
		alignItems: 'center',
		justifyContent: 'center',
	},
	metadata: {
		position: 'absolute',
		justifyContent: 'center',
		transformOrigin: 'left center',
	},
	title: { fontWeight: 'bold' },
})
