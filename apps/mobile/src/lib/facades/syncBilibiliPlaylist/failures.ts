/** B 站风控或限流时返回的状态码，既可能是 HTTP 状态码，也可能是响应里的 code */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
	412, 429, -352, -412, -509, -799,
])

export function isRateLimitCode(code: number): boolean {
	return RATE_LIMIT_CODES.has(code)
}
