export type WebDavErrorKind =
	| 'authentication'
	| 'permission'
	| 'not-found'
	| 'network'
	| 'protocol'
	| 'unknown'

export class WebDavError extends Error {
	readonly kind: WebDavErrorKind
	readonly status?: number

	constructor(
		kind: WebDavErrorKind,
		message: string,
		options?: { cause?: unknown; status?: number },
	) {
		super(message, { cause: options?.cause })
		this.name = 'WebDavError'
		this.kind = kind
		this.status = options?.status
	}
}
