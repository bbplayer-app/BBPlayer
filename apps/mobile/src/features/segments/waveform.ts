import { BBPlayerWaveform } from '@bbplayer/native'
import { File, Paths } from 'expo-file-system'
import md5 from 'md5'

import { bilibiliApi } from '@/lib/api/bilibili/api'
import { BILIBILI_WEB_USER_AGENT } from '@/lib/api/bilibili/client'
import type { Track } from '@/types/core/media'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

const BINS = 8192
let serial = 0

export function getSource(track: Track) {
	if (track.source === 'local')
		return { uri: track.localMetadata.localPath } as const
	const { bvid, cid, bilibiliStreamUrl } = track.bilibiliMetadata

	if (bilibiliStreamUrl?.type === 'local')
		return { uri: bilibiliStreamUrl.url } as const

	return { bvid, cid }
}

type Source = ReturnType<typeof getSource>

export type WaveformProgress = { label: string; peaks?: number[] }

export async function loadWaveform(
	source: Source,
	duration: number,
	signal: AbortSignal,
	report: (progress: WaveformProgress) => void,
) {
	const controller = new AbortController()
	const id = Date.now() + '-' + serial++
	let timer: ReturnType<typeof setTimeout> | undefined
	const cancel = () => controller.abort()
	signal.addEventListener('abort', cancel)

	if (signal.aborted) cancel()

	function progress(label: string, timeout: number, peaks?: number[]) {
		if (controller.signal.aborted) return
		clearTimeout(timer)
		timer = setTimeout(cancel, timeout)
		report({ label, peaks })
	}

	async function decode(uri: string) {
		if (controller.signal.aborted) throw new Error('已取消')
		const native = BBPlayerWaveform

		if (!native) throw new Error('请更新应用以加载波形')
		progress(
			'正在分析音频',
			native.extractProgressiveAsync
				? 30000
				: Math.min(600000, Math.max(60000, duration)),
		)

		if (!native.extractProgressiveAsync)
			return native.extractAsync(uri, duration, BINS)

		const peaks = Array<number>(BINS).fill(0)

		const listener = native.addListener('onWaveformProgress', (event) => {
			if (event.id !== id) return

			for (let i = 0; i < event.values.length; i++)
				peaks[event.offset + i] = event.values[i]

			const percent = Math.floor(
				((event.offset + event.values.length) * 100) / BINS,
			)

			progress('正在分析音频 ' + percent + '%', 30000, peaks.slice())
		})

		const stop = () => {
			listener.remove()
			native.cancelExtraction(id)
		}

		controller.signal.addEventListener('abort', stop)

		try {
			return await native.extractProgressiveAsync(uri, duration, BINS, id)
		} finally {
			listener.remove()
			controller.signal.removeEventListener('abort', stop)
		}
	}

	async function run() {
		progress('正在读取音轨', 20000)

		if (source.uri !== undefined) return decode(source.uri)

		const cache = new File(
			Paths.cache,
			'peaks-v1-' +
				md5(JSON.stringify([source.bvid, source.cid, duration])) +
				'.bin',
		)

		try {
			if (cache.exists) {
				const data = await cache.bytes()

				if (data.byteLength === BINS * 4) {
					const values = Array.from(
						new Float32Array(data.buffer, data.byteOffset, BINS),
					)

					if (values.every((v) => Number.isFinite(v) && v >= 0)) return values
				}
			}
		} catch {
			// The OS can evict cache entries while the editor opens.
		}

		const result = await downloadAndDecode(
			source,
			controller.signal,
			decode,
			progress,
			id,
		)

		if (!controller.signal.aborted) {
			try {
				await cache.write(new Uint8Array(Float32Array.from(result).buffer))
			} catch {
				// Cache writes are optional, including on low storage.
			}
		}

		return result
	}

	try {
		const timeout = new Promise<never>((_, reject) => {
			const fail = () => reject(new Error('波形加载超时'))

			if (controller.signal.aborted) fail()
			else controller.signal.addEventListener('abort', fail, { once: true })
		})

		return await Promise.race([timeout, run()])
	} finally {
		clearTimeout(timer)
		signal.removeEventListener('abort', cancel)
	}
}

async function downloadAndDecode(
	source: Extract<Source, { bvid: string }>,
	signal: AbortSignal,
	decode: (uri: string) => Promise<number[]>,
	progress: (label: string, timeout: number) => void,
	id: string,
) {
	const { bvid } = source

	const cid =
		source.cid ||
		(await returnOrThrowAsync(bilibiliApi.getVideoDetails({ bvid, signal })))
			.cid

	const { dash, durl } = await returnOrThrowAsync(
		bilibiliApi.getAudioStreamInfo({ bvid, cid, signal, audioQuality: 30216 }),
	)

	const audio =
		dash?.audio?.find((item) => item.id === 30216) ?? dash?.audio?.[0]

	const url = audio?.baseUrl || audio?.base_url || durl?.[0]?.url

	if (!url || (!audio && durl && durl.length > 1))
		throw new Error('无法获取完整音轨')

	if (signal.aborted) throw new Error('已取消')
	const file = new File(Paths.cache, 'waveform-' + id + '.mp4')

	try {
		progress('正在下载音轨', 30000)
		let last = 0
		await File.downloadFileAsync(url, file, {
			headers: {
				'User-Agent': BILIBILI_WEB_USER_AGENT,
				Referer: 'https://www.bilibili.com/',
			},
			signal,
			onProgress: ({ bytesWritten, totalBytes }) => {
				if (Date.now() - last < 300) return
				last = Date.now()

				const size =
					totalBytes > 0
						? Math.floor((bytesWritten * 100) / totalBytes) + '%'
						: (bytesWritten / 1048576).toFixed(1) + ' MB'

				progress('正在下载音轨 ' + size, 30000)
			},
		})

		return await decode(file.uri)
	} finally {
		if (file.exists) file.delete()
	}
}
