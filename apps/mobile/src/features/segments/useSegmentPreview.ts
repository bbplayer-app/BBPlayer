import { Orpheus, RepeatMode, TransitionReason } from '@bbplayer/orpheus'
import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'

import { setPlayerRepeatMode } from '@/hooks/player/usePlaybackOptions'
import type { Track } from '@/types/core/media'
import { convertToOrpheusTrack } from '@/utils/player'
import toast from '@/utils/toast'

import type { SegmentRange } from './timeline'

async function startPreview(
	track: Track,
	{ startMs, endMs }: SegmentRange,
	onPosition: (ms: number) => void,
	onEnd: () => void,
) {
	const converted = convertToOrpheusTrack(track)

	if (converted.isErr()) throw converted.error
	const id = 'segment-preview::' + Date.now()

	const [previous, position, playing, repeat] = await Promise.all([
		Orpheus.getCurrentTrack(),
		Orpheus.getPosition(),
		Orpheus.getIsPlaying(),
		Orpheus.getRepeatMode(),
	])

	const preview = {
		...converted.value,
		id,
		startMs,
		endMs,
		sourceKey: track.playbackRange?.sourceKey ?? track.uniqueKey,
		duration: (endMs - startMs) / 1000,
	}

	let started = false

	const subscriptions = [
		Orpheus.addListener('onTrackStarted', (event) => {
			if (event.trackId === id) {
				if (started && event.reason === TransitionReason.REPEAT) onEnd()
				started = true
			} else if (started) onEnd()
		}),
		Orpheus.addListener('onPositionUpdate', (event) => {
			if (started)
				onPosition(Math.min(endMs, startMs + Math.round(event.position * 1000)))
		}),
		Orpheus.addListener('onTrackFinished', (event) => {
			if (event.trackId === id) onEnd()
		}),
		Orpheus.addListener('onPlayerError', () => {
			toast.error('试听失败')
			onEnd()
		}),
	]

	async function cleanup() {
		for (const subscription of subscriptions) subscription.remove()

		try {
			if ((await Orpheus.getCurrentTrack())?.id === id) {
				await Orpheus.pause()

				if (previous) {
					const index = (await Orpheus.getQueue()).findIndex(
						(item) => item.id === previous.id,
					)

					if (index >= 0) {
						await Orpheus.skipTo(index)
						await Orpheus.seekTo(position)

						if (playing) await Orpheus.play()
						else await Orpheus.pause()
					}
				}
			}
		} finally {
			try {
				const index = (await Orpheus.getQueue()).findIndex(
					(item) => item.id === id,
				)

				if (index >= 0) await Orpheus.removeTrack(index)
			} finally {
				if (
					repeat !== RepeatMode.TRACK &&
					(await Orpheus.getRepeatMode()) === RepeatMode.TRACK
				)
					await setPlayerRepeatMode(repeat)
			}
		}
	}

	try {
		// Prevent auto-advance before JS receives the end event.
		if (repeat !== RepeatMode.TRACK) await setPlayerRepeatMode(RepeatMode.TRACK)
		await Orpheus.addToEnd([preview], id, false)
		started = true

		return cleanup
	} catch (error) {
		await cleanup()
		throw error
	}
}

export function useSegmentPreview(
	track: Track,
	onPosition: (ms: number) => void,
) {
	const [active, setActive] = useState(false)
	const pending = useRef<Promise<() => Promise<void>> | null>(null)
	const stopping = useRef(Promise.resolve())

	const stop = useCallback(() => {
		const session = pending.current

		if (session) {
			pending.current = null
			setActive(false)
			stopping.current = session
				.then(
					(cleanup) => cleanup(),
					() => undefined,
				)
				.catch(() => {
					toast.error('恢复播放队列失败')
				})
		}

		return stopping.current
	}, [])

	useFocusEffect(
		useCallback(
			() => () => {
				void stop()
			},
			[stop],
		),
	)

	function play(range: SegmentRange) {
		const session = stop().then(() =>
			startPreview(
				track,
				range,
				(ms) => {
					if (pending.current === session) onPosition(ms)
				},
				() => {
					if (pending.current !== session) return
					onPosition(range.startMs)
					void stop()
				},
			),
		)

		pending.current = session
		setActive(true)
		void session.catch(() => {
			if (pending.current === session) {
				void stop()
				toast.error('无法开始试听')
			}
		})
	}

	return { active, play, stop }
}
