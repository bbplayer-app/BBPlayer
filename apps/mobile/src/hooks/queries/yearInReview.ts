import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import { computeYearInReview } from '@/lib/yearInReview/stats'

export const yearInReviewKeys = {
	all: ['yearInReview'] as const,
	year: (year: number) => [...yearInReviewKeys.all, year] as const,
}

export const useYearInReview = (year: number) => {
	return useTracedQuery({
		span: { name: 'year_in_review.compute' },
		queryKey: yearInReviewKeys.year(year),
		queryFn: () => computeYearInReview(year),
		networkMode: 'always',
		staleTime: 0,
	})
}
