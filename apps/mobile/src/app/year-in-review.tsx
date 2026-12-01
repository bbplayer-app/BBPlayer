import { PermissionStatus } from 'expo'
import * as MediaLibrary from 'expo-media-library'
import { useRouter } from 'expo-router'
import * as Sharing from 'expo-sharing'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, StatusBar, StyleSheet, View } from 'react-native'
import { Icon, Text } from 'react-native-paper'
import Animated, {
	cancelAnimation,
	Easing,
	FadeIn,
	FadeInDown,
	FadeOut,
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { captureRef, type ViewShotRef } from 'react-native-view-shot'
import { scheduleOnRN } from 'react-native-worklets'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import {
	CoverPage,
	DiscoveryPage,
	usePageStyles,
	TimePage,
	TopArtistsPage,
	TopTracksPage,
	TotalPage,
} from '@/features/yearInReview/pages'
import {
	formatListenTime,
	buildPalette,
	glowColor,
	hashSeed,
	hueFromSeed,
	makeStyles,
	PaletteContext,
	usePalette,
} from '@/features/yearInReview/palette'
import {
	focusIn,
	StoryBackground,
	useImageHue,
} from '@/features/yearInReview/parts'
import { ShareCard } from '@/features/yearInReview/ShareCard'
import {
	type TitleMode,
	TitleModeContext,
} from '@/features/yearInReview/titleMode'
import { useYearInReview } from '@/hooks/queries/yearInReview'
import {
	useYearInReviewAvailability,
	yearInReviewWindow,
} from '@/lib/yearInReview/availability'
import type { YearInReview } from '@/lib/yearInReview/stats'
import { resolveTrackCover } from '@/utils/imageUrl'
import log from '@/utils/log'
import { storage } from '@/utils/mmkv-instance'
import toast from '@/utils/toast'

const logger = log.extend('YearInReview')

/** 每页自动停留的时长 */
const PAGE_DURATION_MS = 8000

type PageKey =
	| 'cover'
	| 'total'
	| 'tracks'
	| 'artists'
	| 'time'
	| 'discovery'
	| 'share'

function buildPages(data: YearInReview): PageKey[] {
	const pages: PageKey[] = ['cover', 'total']

	if (data.topTracks.length > 0) pages.push('tracks')

	if (data.topArtists.length > 0) pages.push('artists')
	pages.push('time', 'discovery', 'share')

	return pages
}

/**
 * 所有段共用一个进度值：progress = 当前页序号 + 本页已走的比例。
 * 每段只看自己那一截，翻页时只改这一个值，所有段在同一帧里一起更新，不会闪
 */
function ProgressSegment({
	order,
	progress,
}: {
	order: number
	progress: ReturnType<typeof useSharedValue<number>>
}) {
	const styles = useStyles()

	const fillStyle = useAnimatedStyle(() => ({
		width: `${Math.min(1, Math.max(0, progress.value - order)) * 100}%`,
	}))

	return (
		<View style={styles.segment}>
			<Animated.View style={[styles.segmentFill, fillStyle]} />
		</View>
	)
}

/** 第一次进入内容页时在底部提示一下怎么翻页，几秒后自己消失，不挡内容也不暂停 */
const HINT_DURATION_MS = 3200

function GestureHint({ onDone }: { onDone: () => void }) {
	const styles = useStyles()
	const palette = usePalette()

	useEffect(() => {
		const timer = setTimeout(onDone, HINT_DURATION_MS)

		return () => clearTimeout(timer)
	}, [onDone])

	return (
		<Animated.View
			testID='year-in-review-hint'
			entering={FadeInDown.delay(600)
				.duration(360)
				.easing(Easing.out(Easing.cubic))}
			exiting={FadeOut.duration(240)}
			style={styles.hint}
			pointerEvents='none'
		>
			<Icon
				source='gesture-tap'
				size={16}
				color={palette.text}
			/>
			<Text style={styles.hintText}>轻触左右翻页 · 长按暂停</Text>
		</Animated.View>
	)
}

/** 每页背后的超大号关键词 */
function watermarkFor(key: PageKey, data: YearInReview) {
	switch (key) {
		case 'cover':
			return ''
		case 'total':
			return data.totalDuration >= 3600
				? `${formatListenTime(data.totalDuration).value}H`
				: `${formatListenTime(data.totalDuration).value}MIN`
		case 'tracks':
			return '#01'
		case 'artists':
			return 'UP'
		case 'time':
			return `${String(data.hourly.indexOf(Math.max(...data.hourly))).padStart(2, '0')}:00`
		case 'discovery':
			return 'NEW'
		case 'share':
			return ''
	}
}

const SHARE_CARD_WIDTH = 340

/** 分享页里卡片以外的高度：按钮 52 + 页面上下内边距 20 + 两处间距 16 */
const SHARE_CHROME = 52 + 20 + 16 * 2

function SharePage({ data }: { data: YearInReview }) {
	const styles = useStyles()
	const pageStyles = usePageStyles()
	const palette = usePalette()

	const viewShotRef = useRef<ViewShotRef>(null)
	const [permissionResponse, requestPermission] = MediaLibrary.usePermissions()
	const [busy, setBusy] = useState(false)
	const [cardHeight, setCardHeight] = useState(0)
	const [pageHeight, setPageHeight] = useState(0)

	// 矮屏或完整标题让卡片放不下时整体缩小；保存的图片截的是卡片本身，不受缩放影响
	const scale =
		cardHeight > 0 && pageHeight > 0
			? Math.min(1, (pageHeight - SHARE_CHROME) / cardHeight)
			: 1

	const run = async (action: 'save' | 'share') => {
		if (busy) return
		setBusy(true)

		try {
			const uri = await captureRef(viewShotRef, {
				format: 'png',
				quality: 1,
				result: 'tmpfile',
				fileName: `bbplayer-year-in-review-${data.year}-${Date.now()}`,
			})

			if (action === 'save') {
				if (permissionResponse?.status !== PermissionStatus.GRANTED) {
					const { status } = await requestPermission()

					if (status !== PermissionStatus.GRANTED) {
						toast.error('无法保存图片', { description: '请允许访问相册' })

						return
					}
				}

				await MediaLibrary.Asset.create(uri)
				toast.success('已保存到相册')
			} else if (await Sharing.isAvailableAsync()) {
				await Sharing.shareAsync(uri)
			} else {
				toast.error('分享不可用')
			}
		} catch (error) {
			logger.error(
				'year_in_review.share_failed',
				{ 'share.action': action },
				error,
			)
			toast.error('生成图片失败')
		} finally {
			setBusy(false)
		}
	}

	return (
		<View
			style={[pageStyles.page, styles.sharePage]}
			onLayout={(event) => setPageHeight(event.nativeEvent.layout.height)}
		>
			<View
				style={[
					styles.shareCardSlot,
					cardHeight > 0 && {
						width: SHARE_CARD_WIDTH * scale,
						height: cardHeight * scale,
					},
				]}
			>
				{/* 缩放放在外层：进场动画的 transform 会覆盖同一个 View 上的 scale */}
				<View
					style={[styles.shareCardScaled, { transform: [{ scale }] }]}
					onLayout={(event) => setCardHeight(event.nativeEvent.layout.height)}
				>
					<Animated.View entering={focusIn(80, 600)}>
						<ShareCard
							data={data}
							viewShotRef={viewShotRef}
						/>
					</Animated.View>
				</View>
			</View>
			<Animated.View
				entering={FadeInDown.delay(520)
					.duration(360)
					.easing(Easing.out(Easing.cubic))}
				style={styles.shareActions}
			>
				<Pressable
					testID='year-in-review-save'
					style={[styles.actionButton, styles.actionSecondary]}
					onPress={() => void run('save')}
					disabled={busy}
				>
					<Icon
						source='download'
						size={18}
						color={palette.text}
					/>
					<Text style={styles.actionSecondaryText}>保存图片</Text>
				</Pressable>
				<Pressable
					testID='year-in-review-share'
					style={[styles.actionButton, styles.actionPrimary]}
					onPress={() => void run('share')}
					disabled={busy}
				>
					<Icon
						source='share-variant'
						size={18}
						color={palette.onPrimary}
					/>
					<Text style={styles.actionPrimaryText}>分享</Text>
				</Pressable>
			</Animated.View>
		</View>
	)
}

/**
 * 先取年度歌曲封面和年度 UP 主头像的色相，再生成整份报告的配色。
 * 取色结束前不展示，免得配色在封面页上中途变色
 */
function Stories({ data }: { data: YearInReview }) {
	const topTrack = data.topTracks[0]
	const topArtist = data.topArtists[0]

	const track = useImageHue(
		topTrack ? resolveTrackCover(topTrack.uniqueKey, topTrack.coverUrl) : null,
	)

	const artist = useImageHue(topArtist?.avatarUrl)

	const palette = useMemo(() => {
		const seed = hashSeed(
			`${data.year}|${topTrack?.uniqueKey ?? ''}|${topArtist?.name ?? ''}`,
		)

		return buildPalette(track.hue ?? artist.hue ?? hueFromSeed(seed))
	}, [data.year, topTrack?.uniqueKey, topArtist?.name, track.hue, artist.hue])

	// 封面取不到色相时要用头像的，等头像也取完再显示，免得显示后整体换色
	if (!track.done || (track.hue === null && !artist.done)) return null

	return (
		<PaletteContext value={palette}>
			<StoriesContent
				data={data}
				trackHue={track.hue}
				artistHue={artist.hue}
			/>
		</PaletteContext>
	)
}

function StoriesContent({
	data,
	trackHue,
	artistHue,
}: {
	data: YearInReview
	trackHue: number | null
	artistHue: number | null
}) {
	const styles = useStyles()
	const palette = usePalette()

	const router = useRouter()
	const insets = useSafeAreaInsets()
	const pages = useMemo(() => buildPages(data), [data])
	const [index, setIndex] = useState(0)
	const [holding, setHolding] = useState(false)
	const [hintSeen, setHintSeen] = useState(false)
	const dismissHint = useCallback(() => setHintSeen(true), [])
	const [titleMode, setTitleMode] = useState<TitleMode>('clean')
	const progress = useSharedValue(0)

	const key = pages[index]
	const isLast = index === pages.length - 1
	const showHint = !hintSeen && key !== 'cover' && key !== 'share'
	const paused = holding
	const chrome = key !== 'cover' && key !== 'share'

	const accent =
		(key === 'tracks' && trackHue !== null && glowColor(trackHue)) ||
		(key === 'artists' && artistHue !== null && glowColor(artistHue)) ||
		palette.glow[key]

	const goTo = useCallback(
		(next: number) => {
			setIndex(Math.max(0, Math.min(pages.length - 1, next)))
		},
		[pages.length],
	)

	// 自动翻页的回调是排队执行的，期间用户可能已经手动翻过页，只在还停在原页时才前进
	const advanceFrom = useCallback(
		(from: number) => {
			setIndex((current) =>
				current === from ? Math.min(pages.length - 1, from + 1) : current,
			)
		},
		[pages.length],
	)

	const shownIndex = useRef(-1)

	// 换页时把进度跳到这一页的起点；暂停时停在原处，继续时接着走完剩下的时间
	useEffect(() => {
		cancelAnimation(progress)

		if (shownIndex.current !== index) {
			shownIndex.current = index
			progress.value = index
		}

		if (key === 'cover') return

		if (isLast) {
			progress.value = index + 1

			return
		}

		if (paused) return

		const remaining = Math.max(0, index + 1 - progress.value)

		progress.value = withTiming(
			index + 1,
			{ duration: remaining * PAGE_DURATION_MS, easing: Easing.linear },
			(finished) => {
				if (finished) scheduleOnRN(advanceFrom, index)
			},
		)
	}, [advanceFrom, index, isLast, key, paused, progress])

	const page = (() => {
		switch (key) {
			case 'cover':
				return (
					<CoverPage
						data={data}
						onStart={() => goTo(1)}
						titleMode={titleMode}
						onTitleModeChange={setTitleMode}
					/>
				)
			case 'total':
				return <TotalPage data={data} />
			case 'tracks':
				return <TopTracksPage data={data} />
			case 'artists':
				return <TopArtistsPage data={data} />
			case 'time':
				return <TimePage data={data} />
			case 'discovery':
				return <DiscoveryPage data={data} />
			case 'share':
				return <SharePage data={data} />
		}
	})()

	return (
		<TitleModeContext value={titleMode}>
			<View
				style={[
					styles.root,
					{ paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 },
				]}
			>
				<StoryBackground
					pageKey={key}
					accent={accent}
					watermark={watermarkFor(key, data)}
				/>
				{/* 封面和分享页不计时，进度条隐去但保留位置，换页时内容不跳 */}
				<View style={[styles.progressRow, !chrome && styles.hidden]}>
					{pages.map((p, i) => (
						<ProgressSegment
							key={p}
							order={i}
							progress={progress}
						/>
					))}
				</View>
				<View style={styles.topBar}>
					<Pressable
						testID='year-in-review-close'
						hitSlop={12}
						onPress={() => router.back()}
					>
						<Icon
							source='close'
							size={22}
							color={palette.text}
						/>
					</Pressable>
				</View>

				<View style={styles.stage}>
					{/* 按 key 重新挂载，让每页的进场动画重新播放 */}
					<Animated.View
						key={key}
						entering={FadeIn.duration(220)}
						exiting={FadeOut.duration(180)}
						style={StyleSheet.absoluteFill}
					>
						{page}
					</Animated.View>
					{/* 左右两侧点按翻页，长按暂停；最后一页和封面不盖住按钮 */}
					{key !== 'share' && key !== 'cover' && (
						<View
							style={StyleSheet.absoluteFill}
							pointerEvents='box-none'
						>
							<Pressable
								testID='year-in-review-prev'
								style={styles.tapLeft}
								onPress={() => goTo(index - 1)}
								onLongPress={() => setHolding(true)}
								onPressOut={() => setHolding(false)}
							/>
							<Pressable
								testID='year-in-review-next'
								style={styles.tapRight}
								onPress={() => goTo(index + 1)}
								onLongPress={() => setHolding(true)}
								onPressOut={() => setHolding(false)}
							/>
						</View>
					)}
					{showHint && <GestureHint onDone={dismissHint} />}
				</View>
				{key === 'share' && (
					<Pressable
						style={styles.replay}
						hitSlop={8}
						onPress={() => goTo(0)}
					>
						<Icon
							source='replay'
							size={16}
							color={palette.textDim}
						/>
						<Text style={styles.replayText}>从头再看一遍</Text>
					</Pressable>
				)}
			</View>
		</TitleModeContext>
	)
}

export default function YearInReviewScreen() {
	const styles = useStyles()
	const pageStyles = usePageStyles()

	const router = useRouter()
	const { year, status, open } = useYearInReviewAvailability()
	const { data, isLoading, isError } = useYearInReview(year, open)

	// 不管从横幅还是「我的」进来，看过一次就不再展示横幅
	useEffect(() => {
		if (open) storage.set('year_in_review_banner_seen', year)
	}, [open, year])

	let content: React.ReactNode

	if (!open) {
		const { from } = yearInReviewWindow(year)
		const ended = status === 'ended'

		content = (
			<View style={styles.centered}>
				<Text style={pageStyles.headline}>
					{ended ? `${year} 年度报告已结束` : `${year} 年度报告还没开放`}
				</Text>
				<Text style={pageStyles.body}>
					{ended
						? `${year + 1} 年的报告会在年底开放`
						: `${from.format('M 月 D 日')}起可以查看，到时候再来吧`}
				</Text>
				<Pressable
					style={[
						styles.actionButton,
						styles.actionPrimary,
						styles.emptyButton,
					]}
					onPress={() => router.back()}
				>
					<Text style={styles.actionPrimaryText}>返回</Text>
				</Pressable>
			</View>
		)
	} else if (isLoading) {
		content = (
			<View style={styles.centered}>
				<ActivityIndicator size='large' />
				<Text style={pageStyles.body}>正在翻看你这一年的播放记录…</Text>
			</View>
		)
	} else if (isError || !data) {
		content = (
			<View style={styles.centered}>
				<Text style={pageStyles.headline}>报告生成失败</Text>
				<Text style={pageStyles.body}>请稍后再试</Text>
			</View>
		)
	} else if (data.playCount === 0) {
		content = (
			<View style={styles.centered}>
				<Text style={pageStyles.headline}>{`${year} 年还没有播放记录`}</Text>
				<Text style={pageStyles.body}>多听几首歌，年底再来看看吧</Text>
				<Pressable
					style={[
						styles.actionButton,
						styles.actionPrimary,
						styles.emptyButton,
					]}
					onPress={() => router.back()}
				>
					<Text style={styles.actionPrimaryText}>返回</Text>
				</Pressable>
			</View>
		)
	} else {
		content = <Stories data={data} />
	}

	return (
		<View style={styles.screen}>
			<StatusBar barStyle='light-content' />
			{content}
		</View>
	)
}

const useStyles = makeStyles((palette) =>
	StyleSheet.create({
		screen: { flex: 1, backgroundColor: palette.background },
		root: { flex: 1, backgroundColor: palette.background },
		centered: {
			flex: 1,
			alignItems: 'center',
			justifyContent: 'center',
			gap: 12,
			padding: 32,
		},
		progressRow: {
			flexDirection: 'row',
			gap: 4,
			paddingHorizontal: 12,
		},
		segment: {
			flex: 1,
			height: 3,
			borderRadius: 2,
			backgroundColor: 'rgba(255,255,255,0.25)',
			overflow: 'hidden',
		},
		segmentFill: { height: '100%', backgroundColor: '#fff' },
		hidden: { opacity: 0 },
		topBar: {
			flexDirection: 'row',
			justifyContent: 'flex-end',
			paddingHorizontal: 16,
			paddingVertical: 12,
		},
		stage: { flex: 1 },
		tapLeft: { position: 'absolute', left: 0, top: 0, bottom: 0, width: '30%' },
		tapRight: {
			position: 'absolute',
			right: 0,
			top: 0,
			bottom: 0,
			width: '70%',
		},
		hint: {
			position: 'absolute',
			bottom: 20,
			alignSelf: 'center',
			flexDirection: 'row',
			alignItems: 'center',
			gap: 8,
			paddingVertical: 10,
			paddingHorizontal: 16,
			borderRadius: 20,
			backgroundColor: `${palette.background}b8`,
			borderWidth: StyleSheet.hairlineWidth,
			borderColor: palette.hairline,
		},
		hintText: { color: palette.text, fontSize: 13, fontWeight: '600' },
		sharePage: { alignItems: 'center', justifyContent: 'center' },
		shareCardSlot: { width: SHARE_CARD_WIDTH },
		shareCardScaled: { width: SHARE_CARD_WIDTH, transformOrigin: 'top left' },
		shareActions: { flexDirection: 'row', gap: 12, width: SHARE_CARD_WIDTH },
		actionButton: {
			flex: 1,
			flexDirection: 'row',
			alignItems: 'center',
			justifyContent: 'center',
			gap: 8,
			paddingVertical: 14,
			borderRadius: 28,
		},
		actionPrimary: { backgroundColor: palette.primary },
		actionSecondary: { backgroundColor: palette.secondaryContainer },
		actionPrimaryText: {
			color: palette.onPrimary,
			fontSize: 15,
			fontWeight: '700',
		},
		actionSecondaryText: {
			color: palette.text,
			fontSize: 15,
			fontWeight: '700',
		},
		emptyButton: { flex: 0, paddingHorizontal: 40, marginTop: 12 },
		replay: {
			alignSelf: 'center',
			flexDirection: 'row',
			alignItems: 'center',
			gap: 6,
			padding: 8,
		},
		replayText: { color: palette.textDim, fontSize: 13 },
	}),
)
