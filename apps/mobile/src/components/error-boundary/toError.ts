// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JS 可以 throw 任意值，这里就是把它归一化成 Error 的地方
export function toError(thrown: unknown): Error {
	if (thrown instanceof Error) return thrown

	return new Error(`抛出了非 Error 值：${String(thrown)}`, {
		cause: thrown,
	})
}
