import dayjs from 'dayjs'

import { reviewYear } from './stats'

/**
 * 年度报告的开放时间，按本机时间：当年 12 月 15 日起，到次年 2 月底。
 * 窗口外隐藏所有入口，直接打开页面也只显示还没开放。开发包不受限制，方便调试。
 */
export function yearInReviewWindow(year: number) {
	return {
		from: dayjs(`${year}-12-15`).startOf('day'),
		until: dayjs(`${year + 1}-03-01`).startOf('day'),
	}
}

export function isYearInReviewOpen(now = dayjs()) {
	if (__DEV__) return true
	const { from, until } = yearInReviewWindow(reviewYear(now))

	return !now.isBefore(from) && now.isBefore(until)
}
