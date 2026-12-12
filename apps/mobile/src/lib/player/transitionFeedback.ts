import type {
	TransitionHistoryRecord,
	TransitionHistoryTrack,
} from '@bbplayer/orpheus'
import { File, Paths } from 'expo-file-system'

import log from '@/utils/log'

const logger = log.extend('automix.feedback')

/** 过渡完成后弹评价的开关（调试页控制） */
export const AUTOMIX_FEEDBACK_ENABLED_KEY =
	'automix_transition_feedback_enabled'

const FEEDBACK_FILE = 'automix-feedback.jsonl'

export type TransitionRating = 'good' | 'ok' | 'bad'

export interface TransitionFeedbackEntry {
	schema: 1
	at: number
	rating: TransitionRating
	from: TransitionHistoryTrack | null
	to: TransitionHistoryTrack | null
	/** 完整的过渡历史记录（plan、节拍、mixer 统计、shadow 对比都在里面） */
	record: TransitionHistoryRecord | null
}

/**
 * 追加一条过渡评价。文件在应用私有目录，一行一条 JSON；
 * 量很小，直接 append，后续再做导出/汇总。
 */
export async function saveTransitionFeedback(entry: TransitionFeedbackEntry) {
	const file = new File(Paths.document, FEEDBACK_FILE)

	try {
		await file.write(`${JSON.stringify(entry)}\n`, { append: true })
	} catch (error) {
		logger.warning('feedback.save_failed', {}, error)
	}
}
