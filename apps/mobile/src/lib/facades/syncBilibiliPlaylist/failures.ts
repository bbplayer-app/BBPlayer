import type { BilibiliApiError } from '@/lib/errors/thirdparty/bilibili'

/** B 站风控或限流时返回的状态码，既可能是 HTTP 状态码，也可能是响应里的 code */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
	412, 429, -352, -412, -509, -799,
])

export function isRateLimitCode(code: number): boolean {
	return RATE_LIMIT_CODES.has(code)
}

/** 在途请求仍可能失败，限流错误优先，否则保留第一个错误。 */
export function selectPageListError(
	current: BilibiliApiError | null,
	incoming: BilibiliApiError,
): BilibiliApiError {
	if (!current) return incoming

	if (isRateLimitCode(current.data.msgCode)) return current

	return isRateLimitCode(incoming.data.msgCode) ? incoming : current
}

/**
 * 请求没能送达，或者没等到响应。
 *
 * 只要收到响应，RequestFailed 就会带上 HTTP 状态码，所以没有状态码就是连不上。
 * 不按错误文字判断，因为 Android 和 iOS 的网络错误写法不同。
 */
export function isUnreachable(failure: {
	type?: string
	data: { msgCode: number }
}): boolean {
	return failure.type === 'RequestFailed' && failure.data.msgCode === 0
}
