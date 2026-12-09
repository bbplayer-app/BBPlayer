export interface DelayedVisibilityScheduler {
	setTimeout: typeof setTimeout
	clearTimeout: typeof clearTimeout
}

export type DelayedVisibilityTimer = ReturnType<
	DelayedVisibilityScheduler['setTimeout']
>

const defaultScheduler: DelayedVisibilityScheduler = {
	setTimeout,
	clearTimeout,
}

export type AudioQualityCardState =
	| 'pending'
	| 'checking'
	| 'unconfirmed'
	| 'actual'
	| 'loading'
	| 'load_failed'
	| 'idle'

export function resolveAudioQualityCardState(
	hasPending: boolean,
	isChecking: boolean,
	qualityUnconfirmed: boolean,
	hasActual: boolean,
	qualityLoading: boolean,
	qualityLoadFailed: boolean,
): AudioQualityCardState {
	if (hasPending) {
		return 'pending'
	}

	if (isChecking) {
		return 'checking'
	}

	if (qualityUnconfirmed) {
		return 'unconfirmed'
	}

	if (hasActual) {
		return 'actual'
	}

	if (qualityLoading) {
		return 'loading'
	}

	if (qualityLoadFailed) {
		return 'load_failed'
	}

	return 'idle'
}

export interface PendingSwitchTimer {
	/** 开始计时，已在计时时不重置。delayMs 不传时用创建时的时长 */
	start: (delayMs?: number) => void
	/** 正在计时时换成 delayMs 从头再计；已经 settle 或超时的不再计时 */
	restart: (delayMs?: number) => void
	settle: () => void
	dispose: () => void
}

export function createPendingSwitchTimer(
	delayMs: number,
	onTimeout: () => void,
	scheduler: DelayedVisibilityScheduler = defaultScheduler,
): PendingSwitchTimer {
	let timer: DelayedVisibilityTimer | null = null
	let disposed = false

	const clear = () => {
		if (timer === null) {
			return
		}

		scheduler.clearTimeout(timer)
		timer = null
	}

	const start = (overrideMs?: number) => {
		if (disposed || timer !== null) {
			return
		}

		timer = scheduler.setTimeout(() => {
			timer = null

			if (!disposed) {
				onTimeout()
			}
		}, overrideMs ?? delayMs)
	}

	const restart = (overrideMs?: number) => {
		if (disposed || timer === null) {
			return
		}

		clear()
		start(overrideMs)
	}

	const settle = () => {
		clear()
	}

	const dispose = () => {
		clear()
		disposed = true
	}

	return { start, restart, settle, dispose }
}
