// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JS 可以 throw 任意值，这里就是把它归一化成 Error 的地方
function describe(thrown: unknown): string {
	try {
		return String(thrown)
	} catch {
		// 例如 Object.create(null)：没有 toString，String() 本身会抛 TypeError
		return Object.prototype.toString.call(thrown)
	}
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JS 可以 throw 任意值，这里就是把它归一化成 Error 的地方
export function toError(thrown: unknown): Error {
	if (thrown instanceof Error) return thrown

	return new Error(`抛出了非 Error 值：${describe(thrown)}`, {
		cause: thrown,
	})
}
