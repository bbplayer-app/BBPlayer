import { Orpheus } from '@bbplayer/orpheus'
import { useCallback, useEffect } from 'react'
import { AppState } from 'react-native'
import { useFrameCallback, useSharedValue } from 'react-native-reanimated'
import { scheduleOnUI } from 'react-native-worklets'

import playerProgressEmitter from '@/lib/player/progressListener'

/** 比这更小的前进偏差视为噪声，不去动已经外推的时钟 */
const FORWARD_SNAP_SECONDS = 0.05

/** 原生进度最长的采样周期：iOS 用 0.5s 的周期 observer，Android 每 200ms 采样一次 */
const MAX_NATIVE_SAMPLE_SECONDS = 0.5

/** 判定回退时在采样滞后之外留的余量 */
const BACKWARD_SEEK_MARGIN_SECONDS = 0.5

/**
 * 获取平滑的播放进度 (SharedValue)
 *
 * @param background 是否在后台保持监听事件更新（默认 false）
 */
export default function useSmoothProgress(background = false) {
	const position = useSharedValue(0)
	const duration = useSharedValue(0)
	const buffered = useSharedValue(0)
	const isPlaying = useSharedValue(false)
	const playbackSpeed = useSharedValue(1)
	const isAppActive = useSharedValue(true)

	useFrameCallback(
		useCallback(
			(frameInfo) => {
				'worklet'

				if (
					!isAppActive.value ||
					!isPlaying.value ||
					!frameInfo.timeSincePreviousFrame
				) {
					return
				}

				position.set(
					Math.max(
						position.value,
						Math.min(
							duration.value || Infinity,
							position.value +
								(frameInfo.timeSincePreviousFrame / 1000) *
									playbackSpeed.value,
						),
					),
				)
			},
			[isAppActive, isPlaying, position, duration, playbackSpeed],
		),
	)

	useEffect(() => {
		let disposed = false
		let syncRevision = 0

		/**
		 * 写入新的播放位置。判定必须放在 UI 线程上做：从 JS 线程写 shared value 是
		 * 异步的（Reanimated 会调度到 UI runtime），读到的值在真正落地前可能又被帧回调
		 * 推进，于是「读、判断、写」之间会插入若干帧，一次本意是向前的对齐实际写成回退。
		 *
		 * 播放中的位置只应前进：原生进度是采样值，事件送达时可能比外推时钟更旧
		 * （采样间隔、事件排队、位置随音频缓冲成批推进），直接对齐会把已经显示的秒数
		 * 往回拨（00:22 卡一下退回 00:21）。所以只有明确的跳转才允许回退。
		 *
		 * @param force 强制对齐，仅供跳转、首次挂载和切歌这类必须重设基准的场景使用
		 */
		const applyPosition = (next: number, force = false) => {
			scheduleOnUI(() => {
				'worklet'

				if (force) {
					position.set(next)

					return
				}

				const delta = next - position.value

				// 采样滞后最多一个采样周期（按倍速缩放），比这更大的回退只可能是跳转
				const backwardSeekThreshold =
					MAX_NATIVE_SAMPLE_SECONDS * playbackSpeed.value +
					BACKWARD_SEEK_MARGIN_SECONDS

				if (delta > FORWARD_SNAP_SECONDS || delta < -backwardSeekThreshold) {
					position.set(next)
				}
			})
		}

		const syncState = (force = false) => {
			syncRevision += 1
			const revision = syncRevision
			void Promise.all([
				Orpheus.getPosition(),
				Orpheus.getDuration(),
				Orpheus.getBuffered(),
				Orpheus.getIsPlaying(),
				Orpheus.getPlaybackSpeed(),
			])
				.then(([pos, dur, buf, playing, speed]) => {
					if (disposed || revision !== syncRevision) return
					playbackSpeed.set(speed)
					applyPosition(pos, force)
					duration.set(dur)
					buffered.set(buf)
					isPlaying.set(playing)
				})
				.catch(() => undefined)
		}

		syncState(true)

		const appStateSub = AppState.addEventListener('change', (nextAppState) => {
			const active = nextAppState === 'active'
			isAppActive.set(active)

			if (active) {
				syncState()
			}
		})

		const progressSub = playerProgressEmitter.subscribe('progress', (data) => {
			if (AppState.currentState !== 'active' && !background) return
			duration.set(data.duration)
			buffered.set(data.buffered)
			applyPosition(data.position, data.seeked)
		})

		const stateSub = Orpheus.addListener('onPlaybackStateChanged', (_state) => {
			if (AppState.currentState !== 'active' && !background) return
			syncState()
		})

		const trackSub = Orpheus.addListener('onTrackStarted', () => syncState(true))

		const speedSub = Orpheus.addListener(
			'onPlaybackSpeedChanged',
			({ speed }) => playbackSpeed.set(speed),
		)

		const playingSub = Orpheus.addListener(
			'onIsPlayingChanged',
			({ status }) => {
				isPlaying.set(status)

				if (AppState.currentState !== 'active' && !background) return
				syncState()
			},
		)

		return () => {
			disposed = true
			speedSub.remove()
			progressSub()
			stateSub.remove()
			appStateSub.remove()
			trackSub.remove()
			playingSub.remove()
		}
	}, [
		isPlaying,
		position,
		duration,
		buffered,
		isAppActive,
		background,
		playbackSpeed,
	])

	return { position, duration, buffered }
}
