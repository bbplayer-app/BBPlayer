import type { Span } from '@sentry/react-native'
import * as Application from 'expo-application'
import Constants from 'expo-constants'
import * as Updates from 'expo-updates'
import { err, ok, ResultAsync, type Result } from 'neverthrow'
import { fetch, prefetchOnAppStart } from 'react-native-nitro-fetch'

import { traceOperationResult, traceSpan } from '@/lib/tracing'

const UPDATE_PREFETCH_KEY = 'update-manifest'

export interface ReleaseInfo {
	version: string
	notes: string
	listed_notes?: string[]
	url: string
	downloads?: UpdateDownloads
	forced: boolean
}

export interface UpdateDownloads {
	android?: Record<string, string>
}

export interface UpdateManifest {
	version: string
	notes?: string
	listed_notes?: string[]
	url: string
	downloads?: UpdateDownloads
	forced?: boolean
}

/**
 * 只有官方构建才会检查更新。
 *
 * `Updates.isEnabled` 来自原生配置里的 `updates.enabled`：从源码直接构建
 * （包括下游二次开发）时是 false，此时既不请求官方 APK 更新清单，也不做热更新。
 * 用原生开关而不是 extra 里的标记，是因为热更新的 public config 由发布时生成，
 * 少注入一个环境变量就会让 OTA 之后的客户端误判自己的构建类型。
 */
export const isAppUpdateCheckAvailable = (): boolean =>
	Updates.isEnabled && Boolean(getManifestUrl())

export function registerUpdatePrefetch(): void {
	const manifestUrl = getManifestUrl()

	if (!Updates.isEnabled || !manifestUrl) return
	void prefetchOnAppStart(manifestUrl, { prefetchKey: UPDATE_PREFETCH_KEY })
}

const getManifestUrl = (): string | undefined => {
	const extra = Constants?.expoConfig?.extra as
		| { updateManifestUrl?: string }
		| undefined

	return extra?.updateManifestUrl
}

const toError = (e: unknown): Error =>
	e instanceof Error ? e : new Error(String(e))

const normalizeVersion = (v?: string | null): string => {
	if (!v) return '0.0.0'

	return v.startsWith('v') ? v.slice(1) : v
}

export const compareSemver = (a: string, b: string): number => {
	const pa = normalizeVersion(a)
		.split('.')
		.map((n) => parseInt(n, 10) || 0)

	const pb = normalizeVersion(b)
		.split('.')
		.map((n) => parseInt(n, 10) || 0)

	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const ai = pa[i] ?? 0
		const bi = pb[i] ?? 0

		if (ai > bi) return 1

		if (ai < bi) return -1
	}

	return 0
}

export function fetchLatestRelease(): ResultAsync<ReleaseInfo, Error> {
	return traceOperationResult(
		{ name: 'update.check', op: 'task' },
		(span) => new ResultAsync(fetchLatestReleaseImpl(span)),
	)
}

async function fetchLatestReleaseImpl(
	span: Span,
): Promise<Result<ReleaseInfo, Error>> {
	try {
		const manifestUrl = getManifestUrl()

		if (!manifestUrl) {
			return err(new Error('未在 app.config 中配置更新渠道 updateManifestUrl'))
		}

		const res = await traceSpan(
			span,
			{ name: 'GET update-manifest', op: 'http.client' },
			() =>
				fetch(manifestUrl, {
					cache: 'no-store',
					headers: { prefetchKey: UPDATE_PREFETCH_KEY },
				}),
		)

		if (!res.ok) {
			return err(new Error(`拉取更新信息: ${res.status} ${res.statusText}`))
		}

		const json: unknown = await res.json()

		if (typeof json !== 'object' || json === null) {
			return err(new Error('更新信息格式错误'))
		}

		const obj = json as Record<string, unknown>
		const version = obj.version
		const url = obj.url

		if (typeof version !== 'string' || typeof url !== 'string') {
			return err(new Error('更新信息格式错误'))
		}

		const notes = typeof obj.notes === 'string' ? obj.notes : ''

		const listed_notes =
			Array.isArray(obj.listed_notes) &&
			obj.listed_notes.every((i) => typeof i === 'string')
				? obj.listed_notes
				: undefined

		const forced = typeof obj.forced === 'boolean' ? obj.forced : false

		const downloads =
			typeof obj.downloads === 'object' && obj.downloads !== null
				? parseDownloads(obj.downloads)
				: undefined

		const releaseInfo = {
			version: normalizeVersion(version),
			url,
			notes,
			listed_notes,
			downloads,
			forced,
		}

		return ok(releaseInfo)
	} catch (e) {
		return err(toError(e))
	}
}

/**
 * 检查是否有新版本
 * @returns 如果没有新的版本，返回的 update 为 null
 */
export async function checkForAppUpdate(): Promise<
	Result<{ update: ReleaseInfo | null; currentVersion: string }, Error>
> {
	const currentVersion = normalizeVersion(
		Application.nativeApplicationVersion ?? '0.0.0',
	)

	const latest = await fetchLatestRelease()

	if (latest.isErr()) return err(latest.error)
	const info = latest.value

	if (compareSemver(info.version, currentVersion) <= 0) {
		return ok({ update: null, currentVersion })
	}

	return ok({ update: info, currentVersion })
}

const parseDownloads = (value: object): UpdateDownloads | undefined => {
	const downloads = value as Record<string, unknown>
	const android = parseStringRecord(downloads.android)

	if (!android) return undefined

	return { android }
}

const parseStringRecord = (
	value: unknown,
): Record<string, string> | undefined => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return undefined
	}

	const entries = Object.entries(value)
		.filter(([, v]) => typeof v === 'string')
		.map(([k, v]) => [k, v] as const)

	if (entries.length === 0) return undefined

	return Object.fromEntries(entries)
}
