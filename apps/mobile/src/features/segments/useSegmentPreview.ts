import { Orpheus } from '@bbplayer/orpheus'
import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { createStore, type StoreApi } from 'zustand'

import type { Track } from '@/types/core/media'
import { getInternalPlayUri } from '@/utils/player'
import toast from '@/utils/toast'

import type { SegmentRange } from './timeline'

type Listen = 'sample' | 'continuous' | 'piece' | 'range' | 'transition'

type PreviewState = {
	active: boolean
	loading: boolean
	kind: Listen
	pieceIndex?: number
}

export type PreviewStatus = StoreApi<PreviewState>

let nextRequest = 0

export function useSegmentPreview(
	track: Track,
	onPosition: (ms: number) => void,
) {
	const [status] = useState<PreviewStatus>(() =>
		createStore<PreviewState>(() => ({
			active: false,
			loading: false,
			kind: 'range',
		})),
	)

	const current = useRef<
		| {
				id: string
				update: (ms: number) => void
				startMs: number
				onEnded?: () => void
		  }
		| undefined
	>(undefined)

	// A paused session retains its item and buffer. Only leaving the editor or
	// applying a saved range should give playback back to the main player.
	const release = useCallback(async () => {
		const request = current.current

		if (!request) return
		current.current = undefined
		status.setState({ active: false, loading: false })
		await Orpheus.previewRelease(request.id)
	}, [status])

	const fail = useCallback(
		(id: string) => {
			if (id !== current.current?.id) return
			status.setState({ active: false, loading: false })
			toast.error('试听失败，请重试')
		},
		[status],
	)

	useFocusEffect(
		useCallback(() => {
			if (!('previewPlay' in Orpheus)) return

			const state = Orpheus.addListener('onPreviewStateChanged', (event) => {
				const request = current.current

				if (request?.id !== event.requestId || !status.getState().active) return

				if (event.state === 'buffering' || event.state === 'playing') {
					status.setState({ loading: event.state === 'buffering' })

					return
				}

				if (event.state === 'ended' && request.onEnded) {
					request.onEnded()

					return
				}

				if (event.state === 'ended') request.update(request.startMs)

				status.setState({ active: false, loading: false })
			})

			const progress = Orpheus.addListener(
				'onPreviewPositionChanged',
				(event) => {
					if (
						current.current?.id === event.requestId &&
						status.getState().active
					)
						current.current.update(Math.round(event.positionMs))
				},
			)

			const error = Orpheus.addListener('onPreviewError', (event) =>
				fail(event.requestId),
			)

			return () => {
				state.remove()
				progress.remove()
				error.remove()
				void release().catch(() => toast.error('释放试听播放器失败'))
			}
		}, [status, fail, release]),
	)

	function play(
		{ startMs, endMs }: SegmentRange,
		target:
			| { kind: Exclude<Listen, 'piece'> }
			| { kind: 'piece'; pieceIndex: number } = { kind: 'range' },
		onEnded?: () => void,
	) {
		const url = getInternalPlayUri(track)

		if (!url || !('previewPlay' in Orpheus)) {
			toast.error(url ? '请更新应用以使用试听功能' : '找不到音频地址')

			return
		}

		const sourceKey = track.playbackRange?.sourceKey ?? track.uniqueKey

		const source = {
			id: sourceKey,
			sourceKey,
			url,
			duration: track.playbackRange?.sourceDuration ?? track.duration,
		}

		const id = String(++nextRequest)
		current.current = { id, update: onPosition, startMs, onEnded }
		status.setState({
			active: true,
			loading: true,
			kind: target.kind,
			pieceIndex: target.kind === 'piece' ? target.pieceIndex : undefined,
		})
		onPosition(startMs)
		void Orpheus.previewPlay(source, id, startMs, endMs, false).catch(() =>
			fail(id),
		)
	}

	function pause() {
		const id = current.current?.id

		if (!id || !status.getState().active) return
		status.setState({ active: false, loading: false })
		void Orpheus.previewPause(id).catch(() => fail(id))
	}

	async function position() {
		const id = current.current?.id

		if (!id || !status.getState().active) return
		const ms = await Orpheus.previewPosition(id).catch(() => -1)

		if (ms >= 0 && id === current.current?.id && status.getState().active)
			return Math.round(ms)
	}

	return { status, play, pause, release, position }
}
