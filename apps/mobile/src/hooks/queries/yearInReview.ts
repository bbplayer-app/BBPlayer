import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import {
	computeYearInReview,
	getYearListenSummary,
} from '@/lib/yearInReview/stats'

export const yearInReviewKeys = {
	all: ['yearInReview'] as const,
	year: (year: number) => [...yearInReviewKeys.all, year] as const,
	summary: (year: number) =>
		[...yearInReviewKeys.all, 'summary', year] as const,
}

export const useYearInReview = (year: number, enabled = true) => {
	return useTracedQuery({
		span: { name: 'year_in_review.compute' },
		queryKey: yearInReviewKeys.year(year),
		queryFn: () => computeYearInReview(year),
		networkMode: 'always',
		staleTime: 0,
		enabled,
	})
}

export const useYearListenSummary = (year: number, enabled: boolean) => {
	return useTracedQuery({
		span: { name: 'year_in_review.summary' },
		queryKey: yearInReviewKeys.summary(year),
		queryFn: () => getYearListenSummary(year),
		networkMode: 'always',
		enabled,
	})
}
