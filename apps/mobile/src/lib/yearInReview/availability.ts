import dayjs, { type Dayjs } from 'dayjs'
import { useEffect, useState } from 'react'
import { AppState } from 'react-native'

import { reviewYear } from './stats'

export type YearInReviewStatus = 'upcoming' | 'open' | 'ended'

/**
 * 年度报告的开放时间，按本机时间：当年 12 月 15 日起，到次年 2 月底。
 * 窗口外隐藏所有入口，直接打开页面只显示还没开放或已经结束。开发包不受限制，方便调试。
 */
export function yearInReviewWindow(year: number) {
	return {
		from: dayjs(`${year}-12-15`).startOf('day'),
		until: dayjs(`${year + 1}-03-01`).startOf('day'),
	}
}

export function yearInReviewStatus(now = dayjs()): YearInReviewStatus {
	if (__DEV__) return 'open'
	const { from, until } = yearInReviewWindow(reviewYear(now))

	if (now.isBefore(from)) return 'upcoming'

	return now.isBefore(until) ? 'open' : 'ended'
}

export function isYearInReviewOpen(now = dayjs()) {
	return yearInReviewStatus(now) === 'open'
}

/** 下一个会让报告年份或开放状态变化的时刻 */
function nextBoundary(now: Dayjs) {
	const year = reviewYear(now)
	const { from, until } = yearInReviewWindow(year)
	// reviewYear 在每年 11 月 1 日切换
	const nextYearStart = dayjs(`${now.year()}-11-01`).startOf('day')

	return [from, until, nextYearStart, nextYearStart.add(1, 'year')]
		.filter((t) => t.isAfter(now))
		.reduce((a, b) => (a.isBefore(b) ? a : b))
}

// setTimeout 的上限约 24.8 天，更远的边界分段等待
const MAX_TIMEOUT_MS = 2 ** 31 - 1

function snapshot() {
	const now = dayjs()

	return { year: reviewYear(now), status: yearInReviewStatus(now) }
}

/**
 * 报告年份和开放状态。页面一直挂着时，在窗口边界和回到前台时刷新，
 * 横幅、「我的」入口和报告页共用这一个状态源。
 */
export function useYearInReviewAvailability() {
	const [state, setState] = useState(snapshot)

	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined

		const refresh = () => {
			const next = snapshot()

			setState((prev) =>
				prev.year === next.year && prev.status === next.status ? prev : next,
			)
			clearTimeout(timer)
			const delay = nextBoundary(dayjs()).diff(dayjs()) + 1000

			timer = setTimeout(refresh, Math.min(delay, MAX_TIMEOUT_MS))
		}

		refresh()

		const sub = AppState.addEventListener('change', (appState) => {
			if (appState === 'active') refresh()
		})

		return () => {
			clearTimeout(timer)
			sub.remove()
		}
	}, [])

	return { ...state, open: state.status === 'open' }
}
