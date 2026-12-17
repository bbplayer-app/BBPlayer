import { Orpheus } from '@bbplayer/orpheus'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Checkbox, Dialog, Text, TextInput } from 'react-native-paper'

import Button from '@/components/common/Button'
import { useSleepTimer } from '@/hooks/queries/orpheus'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { toastAndLogError } from '@/utils/error-handling'
import { formatDurationToHHMMSS } from '@/utils/time'
import toast from '@/utils/toast'

const PRESET_DURATIONS = [15, 30, 45, 60] // in minutes

const SleepTimerModal = () => {
	const close = useModalStore((state) => state.close)
	const { data: timer, refetch } = useSleepTimer()
	const [finishTrack, setFinishTrack] = useState(false)
	const checked = timer?.finishTrack ?? finishTrack
	const sleepTimerEndAt = timer?.waiting ? null : timer?.endAt
	const [remainingTime, setRemainingTime] = useState<number | null>(null)
	const [customInputVisible, setCustomInputVisible] = useState(false)
	const [customMinutes, setCustomMinutes] = useState('')

	useEffect(() => {
		if (!sleepTimerEndAt) {
			setRemainingTime(null)

			return
		}

		const update = () =>
			setRemainingTime(
				Math.max(0, Math.ceil((sleepTimerEndAt - Date.now()) / 1000)),
			)

		update()
		const interval = setInterval(update, 1000)

		return () => clearInterval(interval)
	}, [sleepTimerEndAt])

	const startTimer = async (durationMs: number, afterTrack: boolean) => {
		if (afterTrack && Orpheus.setSleepTimerAfterTrack) {
			await Orpheus.setSleepTimerAfterTrack(durationMs)
		} else {
			await Orpheus.setSleepTimer(durationMs)
		}

		await refetch()
	}

	const toggleFinishTrack = async () => {
		if (!timer) {
			setFinishTrack(!checked)

			return
		}

		try {
			await startTimer(Math.max(1, timer.endAt - Date.now()), !checked)
		} catch (e) {
			toastAndLogError('更新定时器失败', e, 'Modal.SleepTimer')
		}
	}

	const handleSetTimer = async (minutes: number) => {
		try {
			await startTimer(minutes * 60 * 1000, checked)
			toast.success('设置定时器成功')
			close('SleepTimer')
		} catch (e) {
			toastAndLogError('设置定时器失败', e, 'Modal.SleepTimer')
		}
	}

	const handleCancelTimer = async () => {
		try {
			await Orpheus.cancelSleepTimer()
			await refetch()
			toast.success('取消定时器成功')
			close('SleepTimer')
		} catch (e) {
			toastAndLogError('取消定时器失败', e, 'Modal.SleepTimer')
		}
	}

	return (
		<>
			<Dialog.Title>定时关闭</Dialog.Title>
			<Dialog.Content>
				{timer?.waiting ? (
					<Text style={styles.promptText}>当前曲目播完后将停止播放</Text>
				) : remainingTime ? (
					<View style={styles.remainingTimeContainer}>
						<Text variant='headlineMedium'>
							剩余 {formatDurationToHHMMSS(remainingTime)}
						</Text>
					</View>
				) : (
					<Text style={styles.promptText}>选择一个预设时间或自定义</Text>
				)}
				{Orpheus.setSleepTimerAfterTrack && (
					<Checkbox.Item
						testID='sleep-timer-finish-track'
						label='播完当前曲目后再停止'
						status={checked ? 'checked' : 'unchecked'}
						disabled={timer?.waiting}
						onPress={toggleFinishTrack}
					/>
				)}
				<View style={styles.presetContainer}>
					{PRESET_DURATIONS.map((minutes) => (
						// On iOS, Paper's Surface moves flexBasis to its inner column,
						// where the percentage would set the button's height instead.
						<View
							key={minutes}
							style={styles.presetButton}
						>
							<Button
								testID='sleep-timer-preset'
								mode='contained-tonal'
								onPress={() => handleSetTimer(minutes)}
							>
								{minutes}
								{'\u2009'}分钟
							</Button>
						</View>
					))}
				</View>
				{customInputVisible ? (
					<View style={styles.customInputContainer}>
						<TextInput
							label='分钟'
							value={customMinutes}
							onChangeText={setCustomMinutes}
							keyboardType='numeric'
							autoFocus
							mode='outlined'
							style={styles.customInput}
						/>
						<Button
							testID='sleep-timer-custom-confirm'
							mode='contained'
							onPress={async () => {
								const minutes = parseInt(customMinutes, 10)

								if (!isNaN(minutes) && minutes > 0) {
									await handleSetTimer(minutes)
								}
							}}
						>
							设置
						</Button>
					</View>
				) : (
					<Button
						mode='text'
						onPress={() => setCustomInputVisible(true)}
					>
						自定义
					</Button>
				)}
			</Dialog.Content>
			<Dialog.Actions>
				{timer && (
					<Button
						testID='sleep-timer-cancel'
						onPress={handleCancelTimer}
						textColor='red'
					>
						取消定时器
					</Button>
				)}
				<Button onPress={() => close('SleepTimer')}>关闭</Button>
			</Dialog.Actions>
		</>
	)
}

const styles = StyleSheet.create({
	remainingTimeContainer: {
		alignItems: 'center',
		marginBottom: 16,
	},
	promptText: {
		textAlign: 'center',
		marginBottom: 16,
	},
	presetContainer: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		justifyContent: 'center',
		gap: 8,
		marginBottom: 8,
	},
	presetButton: {
		flexBasis: '45%',
		flexGrow: 1,
	},
	customInputContainer: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	customInput: {
		flex: 1,
		marginRight: 8,
	},
})

export default SleepTimerModal
