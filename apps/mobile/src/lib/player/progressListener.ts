import { Orpheus } from '@bbplayer/orpheus'

import createStickyEmitter from '@/utils/sticky-mitt'

interface Events {
	progress: {
		position: number
		duration: number
		buffered: number
		/**
		 * 这个进度来自一次明确的跳转（拖动进度条、点歌词、±15s），`position` 已经是跳转目标。
		 * 播放中的进度只应前进，只有带这个标记的事件才允许把已经显示的秒数往回调。
		 */
		seeked?: boolean
	}
}

const playerProgressEmitter = createStickyEmitter<Events>()

Orpheus.addListener('onPositionUpdate', (e) => {
	playerProgressEmitter.emitSticky('progress', {
		position: e.position,
		duration: e.duration,
		buffered: e.buffered,
		seeked: false,
	})
})

export default playerProgressEmitter
