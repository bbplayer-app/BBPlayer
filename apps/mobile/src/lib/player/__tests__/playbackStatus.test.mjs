import assert from 'node:assert/strict'
import test from 'node:test'

import {
	buildPlaybackStatus,
	isAlertDismissed,
	parseBitrate,
	parseClock,
	pruneDismissedAlerts,
} from '../playbackStatus.ts'

const section = (title, items) => ({
	title,
	items: Object.entries(items).map(([label, value]) => ({ label, value })),
})

const item = (status, key) =>
	status.chain[2].items.find((entry) => entry.key === key)

function snapshot(overrides = {}) {
	const base = {
		播放状态: {
			状态: 'READY',
			正在播放: '是',
			播放位置: '2:14 / 4:49',
			'已缓冲（领先播放位置）': '42.6s',
			'倍速 / 音调': '1.0x / 1.0',
			音量: '1.000',
			响度均衡增益: '-3.2 dB',
			'音频会话 ID': '17',
			来源主机: 'upos-sz-mirrorcos.bilivideo.com',
			已完整缓存: '否',
		},
		'音频格式（解码器输入）': {
			MIME: 'audio/flac',
			codecs: 'flac',
			采样率: '48000 Hz',
			声道数: '2',
			码率: '1.21 Mbps',
			'编码器延迟 / 填充': '0 / 0 帧',
		},
		解码器: {
			解码器: 'ffmpegLib-flac',
			初始化耗时: '12ms（3 分钟前）',
			'已送入 / 已输出 buffer': '100 / 100',
			'跳过 / 丢弃 buffer': '0 / 0',
			解码器错误: '0',
			解码路径: 'FFmpeg 软解，输出 2 声道 PCM',
			杜比全景声: '不是杜比音轨',
		},
		'音频输出（AudioTrack）': {
			输出模式: 'PCM',
			编码: 'PCM float',
			采样率: '48000 Hz',
			缓冲大小: '93.8 KB（约 250ms）',
			隧道模式: '否',
			创建于: '3 分钟前',
			'欠载（underrun）次数': '0',
			最近一次欠载: '—',
			'AudioSink 错误': '0',
			最近一次音频错误: '—',
		},
		网络: {
			带宽估计: '18.40 Mbps',
			进行中的加载: '无',
			'已完成加载 / 累计下载': '12 次 / 28.40 MB',
			最近一次加载: '—',
		},
		其他: {
			输出设备: 'USB 音频（FiiO KA3）',
		},
	}

	for (const [title, items] of Object.entries(overrides)) {
		base[title] = { ...base[title], ...items }
	}

	return Object.entries(base).map(([title, items]) => section(title, items))
}

test('parseBitrate / parseClock', () => {
	assert.equal(parseBitrate('1.21 Mbps'), 1_210_000)
	assert.equal(parseBitrate('312 kbps'), 312_000)
	assert.equal(parseBitrate('—'), null)
	assert.equal(parseClock('2:14'), 134_000)
	assert.equal(parseClock('—'), null)
})

test('没有数据时返回 null', () => {
	assert.equal(buildPlaybackStatus([]), null)
})

test('正常无损播放：规格、信号链与结论', () => {
	const status = buildPlaybackStatus(snapshot())

	assert.equal(status.state, 'playing')
	assert.equal(status.positionMs, 134_000)
	assert.equal(status.durationMs, 289_000)
	assert.equal(status.bufferedAheadMs, 42_600)
	assert.deepEqual(status.spec, ['FLAC', '48 kHz', '2 声道', '1.21 Mbps'])
	assert.deepEqual(status.alerts, [])

	const [source, decode, dsp, output, device] = status.chain
	assert.equal(source.main, 'upos-sz-mirrorcos.bilivideo.com')
	assert.deepEqual(source.sub, ['边下边播', '已下 28.40 MB'])
	assert.equal(decode.main, 'FFmpeg 软解')
	assert.equal(decode.tone, 'ok')
	assert.equal(dsp.main, '响度均衡 −3.2 dB')
	assert.equal(dsp.tone, 'dsp')
	assert.deepEqual(
		dsp.items.map((entry) => [entry.key, entry.value, entry.active]),
		[
			['loudness', '−3.2 dB', true],
			['speed', '1.0×', false],
		],
	)
	assert.deepEqual(dsp.sub, [])
	assert.equal(output.main, 'PCM float · 48 kHz')
	assert.deepEqual(output.sub, ['缓冲约 250ms', '非隧道'])
	assert.equal(device.main, 'USB 音频')
	assert.deepEqual(device.sub, ['FiiO KA3'])
	assert.equal(status.verdict.tone, 'dsp')
	assert.equal(status.verdict.text, '无损解码，响度均衡 −3.2 dB')
})

test('弱网欠载：提示置顶，相关环节标红', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: {
				状态: 'BUFFERING',
				正在播放: '否',
				'已缓冲（领先播放位置）': '0.4s',
			},
			'音频格式（解码器输入）': { MIME: 'audio/mp4a-latm', 码率: '192 kbps' },
			'音频输出（AudioTrack）': {
				'欠载（underrun）次数': '3',
				最近一次欠载: '12 秒前，缓冲 186ms，距上次写入 412ms',
			},
			网络: { 带宽估计: '120 kbps' },
		}),
	)

	assert.equal(status.state, 'buffering')
	assert.deepEqual(
		status.alerts.map((alert) => [alert.tone, alert.title]),
		[
			['err', '音频欠载 3 次'],
			['warn', '网速跟不上码率'],
		],
	)
	assert.equal(
		status.alerts[0].text,
		'最近一次 12 秒前：缓冲 186ms，距上次写入 412ms',
	)
	assert.equal(status.chain[0].tone, 'warn')
	assert.equal(status.chain[3].tone, 'err')
	assert.equal(status.verdict.tone, 'err')
})

function underrunSnapshot(count) {
	return snapshot({
		'音频输出（AudioTrack）': {
			'欠载（underrun）次数': String(count),
			最近一次欠载: '12 秒前，缓冲 186ms，距上次写入 412ms',
		},
	})
}

test('关掉的提示：次数不变时隐藏，结论不再报错', () => {
	const dismissed = new Map([['underrun', 1]])
	const status = buildPlaybackStatus(underrunSnapshot(1), dismissed)

	assert.equal(status.alerts.length, 1)
	assert.equal(isAlertDismissed(status.alerts[0], dismissed), true)
	assert.notEqual(status.verdict.tone, 'err')
})

test('关掉的提示：次数再涨就重新出现', () => {
	const dismissed = new Map([['underrun', 1]])
	const status = buildPlaybackStatus(underrunSnapshot(2), dismissed)

	assert.equal(isAlertDismissed(status.alerts[0], dismissed), false)
	assert.equal(status.verdict.tone, 'err')
})

test('提示消失或计数清零后，关闭记录作废', () => {
	const dismissed = new Map([['underrun', 3]])

	assert.equal(pruneDismissedAlerts(dismissed, []).size, 0)

	const reset = buildPlaybackStatus(underrunSnapshot(1), dismissed)

	assert.equal(pruneDismissedAlerts(dismissed, reset.alerts).size, 0)

	const same = buildPlaybackStatus(underrunSnapshot(3), dismissed)

	assert.equal(pruneDismissedAlerts(dismissed, same.alerts).get('underrun'), 3)
})

test('杜比 FFmpeg 软解：全景声丢失要提示', () => {
	const status = buildPlaybackStatus(
		snapshot({
			'音频格式（解码器输入）': { MIME: 'audio/eac3-joc', 声道数: '6' },
			解码器: {
				解码器: 'ffmpegLib-eac3',
				杜比全景声: '未保留：FFmpeg 不处理声音对象，只解出 5.1 基础声道再下混',
			},
		}),
	)

	assert.equal(status.codec, 'E-AC-3 JOC')
	assert.equal(status.chain[1].tone, 'warn')
	assert.ok(status.alerts.some((alert) => alert.title === '全景声没有保留'))
})

test('直通输出：处理环节跳过', () => {
	const status = buildPlaybackStatus(
		snapshot({
			'音频输出（AudioTrack）': {
				输出模式: '直通',
				编码: 'E-AC-3',
				缓冲大小: '64.0 KB',
			},
			解码器: { 解码路径: '直通（不解码，交给系统或外接设备）' },
		}),
	)

	assert.equal(status.chain[1].main, '直通')
	assert.equal(status.chain[2].main, '已跳过')
	assert.equal(status.chain[3].main, '直通 E-AC-3 · 48 kHz')
	assert.equal(status.verdict.text, '原样直通给系统或外接设备，不经过任何处理')
})

test('蓝牙播放无损音源时提醒二次编码', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: { 响度均衡增益: '已关闭' },
			其他: { 输出设备: '蓝牙 A2DP（WH-1000XM5）' },
		}),
	)

	assert.equal(status.chain[4].icon, 'bluetooth')
	assert.equal(status.chain[4].tone, 'warn')
	assert.equal(status.chain[2].main, '未处理')
	assert.equal(status.verdict.tone, 'warn')
})

test('均衡器：开启且有增益时算作处理', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: {
				响度均衡增益: '已关闭',
				均衡器: '已开启，前级 -2.0 dB，限幅器开，频段 +3.0 +1.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0',
			},
		}),
	)

	assert.equal(status.chain[2].main, '均衡器')
	assert.equal(status.chain[2].tone, 'dsp')
	assert.deepEqual(item(status, 'equalizer'), {
		key: 'equalizer',
		label: '均衡器',
		value: '已开启 · 前级 −2.0 dB',
		active: true,
	})
	assert.equal(status.verdict.text, '无损解码，均衡器')
})

test('均衡器：只调前级也算作处理', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: {
				响度均衡增益: '已关闭',
				均衡器: '已开启，前级 +1.5 dB，限幅器关，频段 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0',
			},
		}),
	)

	assert.equal(status.chain[2].main, '均衡器')
	assert.equal(item(status, 'equalizer').value, '已开启 · 前级 +1.5 dB')
	assert.equal(item(status, 'equalizer').active, true)
})

test('均衡器：开启但全为 0 dB 时不算处理', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: {
				响度均衡增益: '已关闭',
				均衡器: '已开启（平直），前级 +0.0 dB，限幅器开，频段 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0',
			},
		}),
	)

	assert.equal(status.chain[2].main, '未处理')
	assert.equal(item(status, 'equalizer').value, '已开启（平直）')
	assert.equal(item(status, 'equalizer').active, false)
	assert.equal(status.verdict.text, '无损解码，未经处理原样输出')
})

test('均衡器：没有平直标记时，即使显示成 0.0 也算处理', () => {
	// 原生 ±0.04 dB 按一位小数会写成 +0.0 / -0.0
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: {
				响度均衡增益: '已关闭',
				均衡器: '已开启，前级 +0.0 dB，限幅器开，频段 -0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0 +0.0',
			},
		}),
	)

	assert.equal(status.chain[2].main, '均衡器')
	assert.equal(item(status, 'equalizer').active, true)
})

test('均衡器：关闭时分项显示已关闭', () => {
	const status = buildPlaybackStatus(
		snapshot({ 播放状态: { 响度均衡增益: '已关闭', 均衡器: '已关闭' } }),
	)

	assert.equal(status.chain[2].main, '未处理')
	assert.equal(item(status, 'equalizer').value, '已关闭')
})

test('杜比音轨跳过响度均衡时分项写明原因', () => {
	const status = buildPlaybackStatus(
		snapshot({
			播放状态: { 响度均衡增益: '杜比音轨不调整', 均衡器: '已关闭' },
		}),
	)

	assert.equal(status.chain[2].main, '未处理')
	assert.equal(item(status, 'loudness').value, '杜比音轨不调整')
	assert.equal(item(status, 'loudness').active, false)
})

test('倍速和音调不是 1 时算作生效', () => {
	const status = buildPlaybackStatus(
		snapshot({ 播放状态: { '倍速 / 音调': '1.25x / 1.1' } }),
	)

	assert.deepEqual(item(status, 'speed'), {
		key: 'speed',
		label: '倍速',
		value: '1.25× · 音调 1.1',
		active: true,
	})
})
