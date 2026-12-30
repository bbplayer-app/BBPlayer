import { useState } from 'react'
import { createStore, type StoreApi } from 'zustand'

import type { Track } from '@/types/core/media'
import * as Haptics from '@/utils/haptics'

import type { ImportChapter } from './commentTimeline'
import {
	adjustBoundary,
	cutPiece,
	adjustRange,
	type SegmentDraft,
	type SegmentRange,
} from './timeline'

export type Piece = SegmentDraft & {
	excluded?: boolean
	automaticTitle?: boolean
	independent?: boolean
}

export interface SavedCuts {
	pieces: Piece[]
	index: number
	point: number
}

export type CutCursor = StoreApi<{ index: number; point: number }>

interface Snapshot {
	pieces: Piece[]
	cursor: CutCursor
}

function center(range: SegmentRange) {
	return Math.floor((range.startMs + range.endMs) / 2)
}

export function useCuts(track: Track, duration: number, saved?: SavedCuts) {
	const [state, setState] = useState<{
		current: Snapshot
		past: Snapshot[]
		future: Snapshot[]
	}>(() => {
		const range = track.playbackRange

		const first: Piece = {
			title: track.title,
			artistName: track.artist?.name ?? '',
			coverUrl: track.coverUrl,
			startMs: range?.segmentId ? range.startMs : 0,
			endMs: range?.segmentId ? range.endMs : duration,
			automaticTitle: true,
		}

		const current: Snapshot = {
			pieces: saved?.pieces ?? [first],
			cursor: createStore(() => ({
				index: saved?.index ?? 0,
				point: saved?.point ?? center(first),
			})),
		}

		return { current, past: [], future: [] }
	})

	const { current, past, future } = state
	const { pieces, cursor } = current

	function commit(
		next: Piece[],
		selected: number,
		at = center(next[selected]),
	) {
		const renamed = next.map((entry, i) => {
			if (!entry.automaticTitle) return entry

			const title =
				next.length === 1 ? track.title : track.title + ' · ' + (i + 1)

			return entry.title === title ? entry : { ...entry, title }
		})

		setState({
			past: [...past.slice(-49), current],
			current: {
				pieces: renamed,
				cursor: createStore(() => ({ index: selected, point: at })),
			},
			future: [],
		})
		void Haptics.performHaptics(Haptics.AndroidHaptics.Context_Click)
	}

	function restore(redo: boolean) {
		const from = redo ? future : past
		const target = from.at(-1)

		if (!target) return
		setState({
			current: target,
			past: redo ? [...past, current] : past.slice(0, -1),
			future: redo ? future.slice(0, -1) : [...future, current],
		})
		void Haptics.performHaptics(Haptics.AndroidHaptics.Clock_Tick)
	}

	// Each undo snapshot owns its cursor. Only the timeline and row highlights subscribe.
	function select(index: number, point = center(pieces[index])) {
		cursor.setState({ index, point })
	}

	function split({ index, point } = cursor.getState(), until = point) {
		const piece = pieces[index]
		const kept = cutPiece(piece, point, until)

		if (!kept || (!kept.length && pieces.length === 1)) return false
		const next = pieces.slice()
		next.splice(
			index,
			1,
			...kept.map((range, i) => ({
				...piece,
				...range,
				automaticTitle: i === 0 ? piece.automaticTitle : true,
			})),
		)

		if (kept.length === 2) commit(next, index + 1, until)
		else commit(next, Math.min(index, next.length - 1))

		return true
	}

	function moveJoin(
		right: number,
		previousEnd: number,
		nextStart = previousEnd,
	) {
		const next = adjustBoundary(pieces, right, previousEnd, nextStart, duration)

		if (!next) return false

		if (next !== pieces) commit(next, right, nextStart)

		return true
	}

	function edit(updated: SegmentDraft, independent: boolean) {
		const { index } = cursor.getState()
		const piece = pieces[index]

		const next = adjustRange(
			pieces,
			index,
			{ startMs: updated.startMs, endMs: updated.endMs },
			duration,
			independent,
		)

		if (!next) return false
		next[index] = {
			...piece,
			...updated,
			independent,
			automaticTitle: piece.automaticTitle && updated.title === piece.title,
		}
		commit(next, index)

		return true
	}

	function remove(merge: boolean, index = cursor.getState().index) {
		const piece = pieces[index]

		if (pieces.length < 2 || (merge && index === 0)) return
		const next = pieces.slice()
		next.splice(index, 1)

		if (merge) {
			const previous = next[index - 1]
			next[index - 1] = {
				...previous,
				startMs: Math.min(previous.startMs, piece.startMs),
				endMs: Math.max(previous.endMs, piece.endMs),
			}
		}

		commit(next, merge ? index - 1 : Math.min(index, next.length - 1))
	}

	function toggle(i: number) {
		const next = pieces.slice()
		next[i] = { ...next[i], excluded: !next[i].excluded }
		const { index, point } = cursor.getState()
		commit(next, index, point)
	}

	function replace(chapters: ImportChapter[]) {
		commit(
			chapters.map((chapter) => ({
				...chapter,
				artistName: track.artist?.name ?? '',
				coverUrl: track.coverUrl,
				automaticTitle: !chapter.title,
			})),
			0,
		)
	}

	return {
		pieces,
		cursor,
		select,
		split,
		moveJoin,
		edit,
		remove,
		toggle,
		replace,
		restore,
		canUndo: !!past.length,
		canRedo: !!future.length,
	}
}
