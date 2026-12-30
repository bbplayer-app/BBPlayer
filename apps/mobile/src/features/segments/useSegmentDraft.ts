import { ArkErrors, type as arkType } from 'arktype'
import { useFocusEffect } from 'expo-router'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { mmkv } from '@/utils/mmkv-instance'
import toast from '@/utils/toast'

import type { SegmentRange } from './timeline'
import type { CutCursor, Piece, SavedCuts } from './useCuts'

interface EditorDraft {
	mode: string
	ab?: SegmentRange & { position: number; loop: boolean }
	cuts?: SavedCuts
}

const rangeFields = { startMs: 'number', endMs: 'number' } as const

const draftSchema = arkType({
	mode: "'ab' | 'segments'",
	'ab?': { ...rangeFields, position: 'number', loop: 'boolean' },
	'cuts?': {
		index: 'number',
		point: 'number',
		pieces: arkType({
			...rangeFields,
			title: 'string',
			artistName: 'string',
			coverUrl: 'string | null',
			'excluded?': 'boolean',
			'automaticTitle?': 'boolean',
			'independent?': 'boolean',
		}).array(),
	},
})

export function readDraft(
	key: string,
	duration: number,
): EditorDraft | undefined {
	const validPoint = (ms: number) =>
		Number.isInteger(ms) && ms >= 0 && ms <= duration

	const validRange = (range: SegmentRange) =>
		validPoint(range.startMs) &&
		validPoint(range.endMs) &&
		range.startMs < range.endMs

	try {
		const value = mmkv.getString(key)

		if (!value) return
		const draft = draftSchema(JSON.parse(value))

		if (draft instanceof ArkErrors) return
		const { ab, cuts } = draft

		if (!ab && !cuts) return

		if (ab && (!validRange(ab) || !validPoint(ab.position))) return

		if (
			cuts &&
			(!cuts.pieces[cuts.index] ||
				!validPoint(cuts.point) ||
				!cuts.pieces.every(validRange))
		)
			return

		return draft
	} catch {
		return
	}
}

interface Options {
	key: string
	initial?: EditorDraft
	mode: string
	ab: SegmentRange
	original: SegmentRange
	loop: boolean
	trimCursor: CutCursor
	pieces: Piece[]
	cursor: CutCursor
	reset: () => void
}

export function useSegmentDraft({
	key,
	initial,
	mode,
	ab,
	original,
	loop,
	trimCursor,
	pieces,
	cursor,
	reset,
}: Options) {
	const [first] = useState(() => ({ pieces, point: cursor.getState().point }))
	const latest = useRef<EditorDraft>(initial ?? { mode: 'ab' })
	const dirty = useRef(false)
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const finished = useRef(false)
	const notified = useRef(false)
	const mounted = useRef(false)
	const notice = useRef<ReturnType<typeof toast.show> | undefined>(undefined)

	const flush = useCallback(() => {
		clearTimeout(timer.current)

		if (!dirty.current) return
		const draft = latest.current

		try {
			if (draft.ab || draft.cuts) mmkv.set(key, JSON.stringify(draft))
			else mmkv.remove(key)
			dirty.current = false
		} catch {
			toast.error('草稿保存失败，请稍后重试')
		}
	}, [key])

	useLayoutEffect(() => {
		function schedule() {
			if (finished.current) return

			const { index, point } = cursor.getState()
			const position = trimCursor.getState().point

			const hasAB =
				loop ||
				ab.startMs !== original.startMs ||
				ab.endMs !== original.endMs ||
				position !== original.startMs

			const hasCuts =
				initial?.cuts || pieces !== first.pieces || point !== first.point

			const draft: EditorDraft = { mode }

			if (hasAB) draft.ab = { ...ab, position, loop }

			if (hasCuts) draft.cuts = { pieces, index, point }

			if (!hasAB && !hasCuts && !latest.current.ab && !latest.current.cuts)
				return

			if (notice.current !== undefined) toast.dismiss(notice.current)
			notice.current = undefined
			latest.current = draft
			dirty.current = true
			clearTimeout(timer.current)
			timer.current = setTimeout(flush, 450)
		}

		if (mounted.current) schedule()
		mounted.current = true

		const unsubscribeCuts = cursor.subscribe(schedule)
		const unsubscribeTrim = trimCursor.subscribe(schedule)

		return () => {
			unsubscribeCuts()
			unsubscribeTrim()
		}
	}, [
		ab,
		cursor,
		first,
		flush,
		initial,
		loop,
		mode,
		original,
		pieces,
		trimCursor,
	])

	useLayoutEffect(() => {
		const subscription = AppState.addEventListener('change', (state) => {
			if (state !== 'active') flush()
		})

		return () => {
			subscription.remove()
			flush()
		}
	}, [flush])

	useFocusEffect(
		useCallback(() => {
			if (initial && !notified.current) {
				notified.current = true
				notice.current = toast.show('已恢复上次编辑的草稿', {
					duration: 6500,
					action: {
						label: '舍弃',
						onClick: () => {
							if (finished.current || notice.current === undefined) return
							finished.current = true
							latest.current = { mode: 'ab' }
							dirty.current = true
							flush()
							reset()
						},
					},
				})
			}

			return () => {
				if (notice.current !== undefined) toast.dismiss(notice.current)
				notice.current = undefined
				flush()
			}
		}, [flush, initial, reset]),
	)

	// A save commits only one tab. Keep edits on the other tab available.
	return function saved(splitting: boolean) {
		finished.current = true
		const draft = latest.current
		dirty.current = true
		latest.current = splitting
			? { mode: 'ab', ab: draft.ab }
			: { mode: 'segments', cuts: draft.cuts }
		flush()
	}
}
