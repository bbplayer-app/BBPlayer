import assert from 'node:assert/strict'
import test from 'node:test'

import {
	createAudioQualityReadVersion,
	estimateAudioQualitySizes,
	formatActualAudioQuality,
	formatAudioQualityLabel,
	getAudioQualityAccessHint,
	getAudioQualityOption,
	getVisibleAudioQualityOptions,
	resolveActualAudioQualityPreference,
	resolveAudioQualityEventOutcome,
	resolveBilibiliAccountTier,
	resolveSelectedAudioQualityPreference,
	shouldSkipAudioQualitySwitch,
} from '../audioQuality.ts'

const qualityValues = (options) => options.map((option) => option.value)

const ALL_QUALITIES = ['low', 'standard', 'high', 'hires', 'dolby']

test('resolveBilibiliAccountTier 无 cookie 时返回 guest', () => {
	assert.equal(
		resolveBilibiliAccountTier({ hasCookie: false, navInfo: null }),
		'guest',
	)
	assert.equal(resolveBilibiliAccountTier({ hasCookie: false }), 'guest')
})

test('resolveBilibiliAccountTier 有 cookie 但 navInfo 缺失时保守降级为 logged_in', () => {
	assert.equal(resolveBilibiliAccountTier({ hasCookie: true }), 'logged_in')
	assert.equal(
		resolveBilibiliAccountTier({ hasCookie: true, navInfo: null }),
		'logged_in',
	)
})

test('resolveBilibiliAccountTier cookie 失效时返回 guest', () => {
	assert.equal(
		resolveBilibiliAccountTier({
			hasCookie: true,
			navInfo: { isLogin: false, vipStatus: 1 },
		}),
		'guest',
	)
})

test('resolveBilibiliAccountTier 普通登录返回 logged_in', () => {
	assert.equal(
		resolveBilibiliAccountTier({
			hasCookie: true,
			navInfo: { isLogin: true, vipStatus: 0 },
		}),
		'logged_in',
	)
})

test('resolveBilibiliAccountTier 顶层 vipStatus 为 1 时返回 vip', () => {
	assert.equal(
		resolveBilibiliAccountTier({
			hasCookie: true,
			navInfo: { isLogin: true, vipStatus: 1 },
		}),
		'vip',
	)
})

test('resolveBilibiliAccountTier 嵌套 vip.status 为 1 时返回 vip', () => {
	assert.equal(
		resolveBilibiliAccountTier({
			hasCookie: true,
			navInfo: { isLogin: true, vipStatus: 0, vip: { status: 1 } },
		}),
		'vip',
	)
})

test('getVisibleAudioQualityOptions 无曲目信息时按账号等级过滤', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'guest',
				availableQualities: null,
			}),
		),
		['low', 'standard'],
	)
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'logged_in',
				availableQualities: undefined,
			}),
		),
		['low', 'standard', 'high'],
	)
	assert.deepEqual(
		qualityValues(getVisibleAudioQualityOptions({ accountTier: 'vip' })),
		ALL_QUALITIES,
	)
})

test('getVisibleAudioQualityOptions 大会员遇到只支持 low/standard/high 的曲目时隐藏 hires/dolby', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'vip',
				availableQualities: ['low', 'standard', 'high'],
			}),
		),
		['low', 'standard', 'high'],
	)
})

test('getVisibleAudioQualityOptions 大会员曲目支持 hires 但不支持 dolby 时仅隐藏 dolby', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'vip',
				availableQualities: ['low', 'standard', 'high', 'hires'],
			}),
		),
		['low', 'standard', 'high', 'hires'],
	)
})

test('getVisibleAudioQualityOptions 普通登录即使曲目含 hires/dolby 也隐藏', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'logged_in',
				availableQualities: ALL_QUALITIES,
			}),
		),
		['low', 'standard', 'high'],
	)
})

test('getVisibleAudioQualityOptions 未登录即使曲目含 high 也隐藏', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'guest',
				availableQualities: ALL_QUALITIES,
			}),
		),
		['low', 'standard'],
	)
})

test('getVisibleAudioQualityOptions 离线缓存忽略曲目可用音轨', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'vip',
				availableQualities: ['low'],
				isFromDownloadCache: true,
			}),
		),
		ALL_QUALITIES,
	)
})

test('getVisibleAudioQualityOptions 曲目可用音轨为空时按账号等级过滤', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'vip',
				availableQualities: [],
			}),
		),
		ALL_QUALITIES,
	)
})

test('getVisibleAudioQualityOptions 大会员曲目仅支持 hires 时只显示 hires', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'vip',
				availableQualities: ['hires'],
			}),
		),
		['hires'],
	)
})

test('getVisibleAudioQualityOptions 账号与曲目交集为空时回退到账号允许集合', () => {
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'logged_in',
				availableQualities: ['dolby'],
			}),
		),
		['low', 'standard', 'high'],
	)
	assert.deepEqual(
		qualityValues(
			getVisibleAudioQualityOptions({
				accountTier: 'guest',
				availableQualities: ['hires', 'dolby'],
			}),
		),
		['low', 'standard'],
	)
})

test('getAudioQualityAccessHint 按账号等级返回简要提示', () => {
	assert.match(getAudioQualityAccessHint('guest') ?? '', /登录/)
	assert.match(getAudioQualityAccessHint('logged_in') ?? '', /大会员/)
	assert.equal(getAudioQualityAccessHint('vip'), null)
})

const createQualityInfo = (overrides = {}) => ({
	preferredQuality: 'high',
	actualKind: 'normal',
	actualStreamId: 30280,
	codecs: 'mp4a.40.2',
	bandwidth: 192000,
	isFallback: false,
	isFromDownloadCache: false,
	availableQualities: [],
	...overrides,
})

test('formatActualAudioQuality 无播放中曲目时返回 null', () => {
	assert.equal(formatActualAudioQuality(null), null)
})

test('formatActualAudioQuality 输出杜比与 Hi-Res 标题与带宽', () => {
	const dolby = formatActualAudioQuality(
		createQualityInfo({ actualKind: 'dolby', actualStreamId: 30250 }),
	)

	const hires = formatActualAudioQuality(
		createQualityInfo({ actualKind: 'hires', actualStreamId: 30251 }),
	)

	assert.equal(dolby?.title, '杜比全景声')
	assert.match(dolby?.subtitle ?? '', /192 kbps/)
	assert.equal(hires?.title, 'Hi-Res 无损')
	assert.match(hires?.subtitle ?? '', /192 kbps/)
})

test('formatActualAudioQuality 把普通音轨的 streamId 映射到具体档位', () => {
	assert.equal(
		formatActualAudioQuality(
			createQualityInfo({ actualStreamId: 30216, bandwidth: 64000 }),
		)?.title,
		'省流 64k',
	)
	assert.equal(
		formatActualAudioQuality(
			createQualityInfo({ actualStreamId: 30232, bandwidth: 132000 }),
		)?.title,
		'标准 132k',
	)
	assert.equal(
		formatActualAudioQuality(
			createQualityInfo({ actualStreamId: 30280, bandwidth: 192000 }),
		)?.title,
		'高品 192k',
	)
	assert.equal(
		formatActualAudioQuality(
			createQualityInfo({ actualStreamId: null, bandwidth: null }),
		)?.title,
		'普通音质',
	)
})

test('formatActualAudioQuality 对离线缓存与 durl 给出专门说明', () => {
	const local = formatActualAudioQuality(
		createQualityInfo({ actualKind: 'local' }),
	)

	const downloaded = formatActualAudioQuality(
		createQualityInfo({ isFromDownloadCache: true }),
	)

	assert.equal(local?.title, '已下载 · AAC')
	assert.equal(downloaded?.title, '已下载 · 高品 192k')
	assert.match(downloaded?.subtitle ?? '', /约 192 kbps · 改音质不影响这首/)

	const legacyHires = formatActualAudioQuality(
		createQualityInfo({
			actualKind: 'hires',
			actualStreamId: 30251,
			codecs: 'flac',
			bandwidth: null,
			isFromDownloadCache: true,
		}),
	)

	assert.equal(legacyHires?.title, '已下载 · Hi-Res 无损')
	assert.equal(legacyHires?.subtitle, '改音质不影响这首')

	const unknownCodec = formatActualAudioQuality(
		createQualityInfo({
			actualKind: 'local',
			codecs: null,
			isFromDownloadCache: true,
		}),
	)

	assert.equal(unknownCodec?.title, '已下载')

	const durl = formatActualAudioQuality(
		createQualityInfo({ actualKind: 'durl', actualStreamId: null }),
	)

	assert.equal(durl?.title, '普通音质')
})

test('formatActualAudioQuality 说明 iOS 开着频谱时放的是 MP4', () => {
	const spectrum = formatActualAudioQuality(
		createQualityInfo({
			preferredQuality: 'hires',
			actualKind: 'durl',
			actualStreamId: null,
			isFallback: true,
			fallbackReason: 'spectrum',
		}),
		'dolby',
	)

	assert.equal(spectrum?.title, '普通音质')
	assert.match(spectrum?.subtitle ?? '', /开着频谱时只能放普通音质/)
	assert.doesNotMatch(
		spectrum?.subtitle ?? '',
		/这个视频只有一种音质|已自动换成|下一首起用/,
	)

	const plainDurl = formatActualAudioQuality(
		createQualityInfo({ actualKind: 'durl', actualStreamId: null }),
	)

	assert.match(plainDurl?.subtitle ?? '', /这个视频只有一种音质/)
})

test('formatActualAudioQuality 频谱关掉后说明这首仍是开着频谱时加载的', () => {
	const info = createQualityInfo({
		preferredQuality: 'high',
		actualKind: 'durl',
		actualStreamId: null,
		isFallback: true,
		fallbackReason: 'spectrum',
	})

	const off = formatActualAudioQuality(info, 'hires', false)

	assert.equal(off?.title, '普通音质')
	assert.doesNotMatch(off?.subtitle ?? '', /开着频谱时只能放普通音质/)
	assert.match(
		off?.subtitle ?? '',
		/开着频谱时加载的.*下一首起用「Hi-Res 无损」/,
	)

	const pending = formatActualAudioQuality(info, undefined, false)

	assert.match(pending?.subtitle ?? '', /下一首起用所选音质/)
})

test('formatActualAudioQuality 在降级时追加降级提示', () => {
	const degraded = formatActualAudioQuality(
		createQualityInfo({ preferredQuality: 'hires', isFallback: true }),
	)

	assert.match(degraded?.subtitle ?? '', /已自动换成/)

	const applied = formatActualAudioQuality(
		createQualityInfo({ preferredQuality: 'high', isFallback: false }),
	)

	assert.doesNotMatch(applied?.subtitle ?? '', /已自动换成/)
})

test('resolveActualAudioQualityPreference 把实际音轨映射为档位', () => {
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'dolby' }),
		),
		'dolby',
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'hires' }),
		),
		'hires',
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'normal', actualStreamId: 30216 }),
		),
		'low',
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'normal', actualStreamId: 30232 }),
		),
		'standard',
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'normal', actualStreamId: 30280 }),
		),
		'high',
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'normal', actualStreamId: 30251 }),
		),
		null,
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ actualKind: 'durl', actualStreamId: null }),
		),
		null,
	)
	assert.equal(
		resolveActualAudioQualityPreference(
			createQualityInfo({ isFromDownloadCache: true }),
		),
		null,
	)
	assert.equal(resolveActualAudioQualityPreference(null), null)
})

test('resolveAudioQualityEventOutcome 判定成功、降级与未确认', () => {
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ preferredQuality: 'hires', actualKind: 'hires' }),
			'hires',
		),
		'applied',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ preferredQuality: 'high', actualStreamId: 30280 }),
			'high',
		),
		'applied',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({
				preferredQuality: 'hires',
				actualKind: 'normal',
				actualStreamId: 30280,
				isFallback: true,
			}),
			'hires',
		),
		'fallback',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({
				preferredQuality: 'low',
				actualStreamId: 30232,
				isFallback: true,
			}),
			'low',
		),
		'fallback',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ actualKind: 'durl', actualStreamId: null }),
			'high',
		),
		'fallback',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ actualStreamId: 30299 }),
			'high',
		),
		'fallback',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ actualKind: 'unknown', actualStreamId: null }),
			'high',
		),
		'awaiting',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ isFromDownloadCache: true }),
			'high',
		),
		'awaiting',
	)
})

test('resolveSelectedAudioQualityPreference 回退到最近的可见档位', () => {
	const visible = getVisibleAudioQualityOptions({ accountTier: 'logged_in' })

	assert.equal(resolveSelectedAudioQualityPreference('high', visible), 'high')
	assert.equal(resolveSelectedAudioQualityPreference('hires', visible), 'high')
	assert.equal(
		resolveSelectedAudioQualityPreference(
			'dolby',
			getVisibleAudioQualityOptions({ accountTier: 'guest' }),
		),
		'standard',
	)
	assert.equal(
		resolveSelectedAudioQualityPreference('low', [
			{ value: 'high', label: '高品', badge: '192k', description: '' },
			{ value: 'hires', label: 'Hi-Res 无损', badge: '无损', description: '' },
		]),
		'high',
	)
	assert.equal(resolveSelectedAudioQualityPreference('dolby', []), 'dolby')
})

test('formatAudioQualityLabel 与 getAudioQualityOption 处理未知档位', () => {
	assert.equal(formatAudioQualityLabel('high'), '高品 (192k)')
	assert.equal(formatAudioQualityLabel('dolby'), '杜比全景声')
	assert.equal(getAudioQualityOption(undefined).value, 'high')
	assert.equal(getAudioQualityOption('low').value, 'low')
})

test('resolveAudioQualityEventOutcome 对 unknown 实际格式返回 awaiting', () => {
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ actualKind: 'unknown', actualStreamId: null }),
			'high',
		),
		'awaiting',
	)
	assert.equal(
		formatActualAudioQuality(createQualityInfo({ actualKind: 'unknown' }))
			?.title,
		'识别中',
	)
	assert.equal(
		formatActualAudioQuality(createQualityInfo({ actualKind: 'unknown' }))
			?.subtitle,
		'稍等一下',
	)
})

test('createAudioQualityReadVersion 让被新事件顶替的旧读取结果作废', () => {
	const readVersion = createAudioQualityReadVersion()
	let actual = null

	const startRead = () => {
		const token = readVersion.begin()

		return (info) => {
			if (readVersion.isCurrent(token)) {
				actual = info
			}
		}
	}

	const applyStaleRead = startRead()
	const eventInfo = createQualityInfo({ actualKind: 'dolby' })

	readVersion.invalidate()
	actual = eventInfo

	applyStaleRead(createQualityInfo({ actualKind: 'normal' }))
	assert.deepEqual(actual, eventInfo)

	const applyFreshRead = startRead()
	const freshInfo = createQualityInfo({ actualKind: 'hires' })

	applyFreshRead(freshInfo)
	assert.deepEqual(actual, freshInfo)

	applyStaleRead(createQualityInfo({ actualKind: 'unknown' }))
	assert.deepEqual(actual, freshInfo)
})

test('createAudioQualityReadVersion 后发起的读取让先前读取作废', () => {
	const readVersion = createAudioQualityReadVersion()
	const first = readVersion.begin()
	const second = readVersion.begin()

	assert.equal(readVersion.isCurrent(first), false)
	assert.equal(readVersion.isCurrent(second), true)
})

test('shouldSkipAudioQualitySwitch 实际档位已确认等于目标时短路', () => {
	assert.equal(
		shouldSkipAudioQualitySwitch({
			preference: 'high',
			next: 'high',
			actualQuality: createQualityInfo({ actualStreamId: 30280 }),
		}),
		true,
	)
	assert.equal(
		shouldSkipAudioQualitySwitch({
			preference: 'high',
			next: 'high',
			actualQuality: createQualityInfo({ actualKind: 'dolby' }),
		}),
		false,
	)
})

test('shouldSkipAudioQualitySwitch 实际音质未知时不短路，点切换仍会重载', () => {
	const unknownCases = [
		null,
		createQualityInfo({ actualKind: 'unknown', actualStreamId: null }),
		createQualityInfo({ actualKind: 'durl', actualStreamId: null }),
		createQualityInfo({ isFromDownloadCache: true }),
		createQualityInfo({ actualKind: 'normal', actualStreamId: 30251 }),
	]

	for (const actualQuality of unknownCases) {
		assert.equal(
			shouldSkipAudioQualitySwitch({
				preference: 'high',
				next: 'high',
				actualQuality,
			}),
			false,
		)
	}

	assert.equal(
		shouldSkipAudioQualitySwitch({
			preference: 'high',
			next: 'high',
			actualQuality: createQualityInfo({ actualStreamId: 30216 }),
		}),
		false,
	)
})

test('shouldSkipAudioQualitySwitch 降级中即使实际档位等于目标也要重载', () => {
	assert.equal(
		shouldSkipAudioQualitySwitch({
			preference: 'high',
			next: 'high',
			actualQuality: createQualityInfo({
				actualStreamId: 30280,
				isFallback: true,
			}),
		}),
		false,
	)
})

test('resolveAudioQualityEventOutcome 结果未确认时返回 awaiting，保留 pending', () => {
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({
				preferredQuality: 'high',
				actualKind: 'unknown',
				actualStreamId: null,
			}),
			'high',
		),
		'awaiting',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({
				preferredQuality: 'high',
				isFromDownloadCache: true,
			}),
			'high',
		),
		'awaiting',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({ preferredQuality: 'high', actualStreamId: 30280 }),
			'high',
		),
		'applied',
	)
	assert.equal(
		resolveAudioQualityEventOutcome(
			createQualityInfo({
				preferredQuality: 'hires',
				actualKind: 'normal',
				actualStreamId: 30280,
				isFallback: true,
			}),
			'hires',
		),
		'fallback',
	)
})

test('estimateAudioQualitySizes：按码率和时长估算每档大小', () => {
	const sizes = estimateAudioQualitySizes({
		info: {
			preferredQuality: 'high',
			actualKind: 'normal',
			actualStreamId: 30280,
			codecs: 'mp4a.40.2',
			bandwidth: 192000,
			isFallback: false,
			isFromDownloadCache: false,
			qualityBandwidths: { standard: 128000, high: 192000, hires: 900000 },
		},
		durationSeconds: 240,
	})

	assert.deepEqual(sizes, {
		standard: '约 3.7 MB · 128 kbps',
		high: '约 5.5 MB · 192 kbps',
		hires: '约 25.7 MB · 900 kbps',
	})
})

test('estimateAudioQualitySizes：已下载、没时长、没数据', () => {
	const base = {
		preferredQuality: 'high',
		actualKind: 'normal',
		actualStreamId: 30280,
		codecs: null,
		bandwidth: null,
		isFallback: false,
		qualityBandwidths: { high: 192000 },
	}

	assert.deepEqual(
		estimateAudioQualitySizes({
			info: { ...base, isFromDownloadCache: true },
			durationSeconds: 240,
		}),
		{},
	)
	assert.deepEqual(
		estimateAudioQualitySizes({
			info: { ...base, isFromDownloadCache: false },
			durationSeconds: 0,
		}),
		{ high: '192 kbps' },
	)
	assert.deepEqual(
		estimateAudioQualitySizes({ info: null, durationSeconds: 240 }),
		{},
	)
})
