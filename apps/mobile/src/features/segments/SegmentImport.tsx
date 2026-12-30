import * as Clipboard from 'expo-clipboard'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Keyboard, Pressable, View } from 'react-native'
import {
	ActivityIndicator,
	Button,
	List,
	Text,
	TextInput,
	useTheme,
} from 'react-native-paper'

import { MenuView } from '@/components/common/FunctionalMenu'
import UniversalCheckbox from '@/components/common/UniversalCheckbox'
import { useTopComments } from '@/hooks/queries/bilibili/comments'
import {
	useGetMultiPageList,
	useGetVideoDetails,
	useGetWebPlayerInfo,
} from '@/hooks/queries/bilibili/video'
import { useMenuActions } from '@/hooks/ui/useMenuActions'
import type { BilibiliTrack, Track } from '@/types/core/media'

import {
	findBestTimeline,
	type ImportChapter as Chapter,
} from './commentTimeline'
import SegmentSheet from './SegmentSheet'
import {
	findOverlaps,
	formatTimestamp,
	overlapDescription,
	parseTimeline,
} from './timeline'

interface Preview {
	chapters: Chapter[]
	source?: string
}

interface LookupProps {
	track: BilibiliTrack
	durationMs: number
	onPaste: () => void
	onFound: (result: Preview) => void
}

function LookupStatus({
	loading,
	retry,
	message,
	onPaste,
}: {
	loading: boolean
	retry?: () => void
	message: string
	onPaste: () => void
}) {
	if (loading)
		return (
			<View style={{ alignItems: 'center', gap: 12, paddingVertical: 20 }}>
				<ActivityIndicator />
				<Text>正在查找时间轴…</Text>
			</View>
		)

	return (
		<>
			<Text>{retry ? '暂时无法获取时间轴，请重试' : message}</Text>
			{retry && <Button onPress={retry}>重试</Button>}
			<Button
				mode='contained-tonal'
				onPress={onPaste}
			>
				粘贴时间轴拆分
			</Button>
		</>
	)
}

function AutoImport({ track, durationMs, onPaste, onFound }: LookupProps) {
	const { bvid, cid, isMultiPage, mainTrackTitle } = track.bilibiliMetadata
	const details = useGetVideoDetails(bvid)
	const comments = useTopComments(bvid)

	const fallback = useGetMultiPageList(
		details.isError && !details.data && (isMultiPage || !cid)
			? bvid
			: undefined,
	)

	const pages = details.data?.pages ?? fallback.data

	const pageId =
		cid ?? (isMultiPage ? undefined : (details.data?.cid ?? pages?.[0]?.cid))

	const page = isMultiPage ? pages?.findIndex((item) => item.cid === pageId) : 0
	const info = useGetWebPlayerInfo(bvid, pageId)

	const loading =
		details.isFetching ||
		comments.isFetching ||
		fallback.isFetching ||
		info.isFetching

	const title = details.data?.title || mainTrackTitle || track.title
	const replies = comments.data
	const description = details.data?.desc
	const points = info.data?.view_points

	const result = useMemo(() => {
		if (loading) return

		const pinned = [
			replies?.top?.upper,
			replies?.top?.admin,
			...(replies?.top_replies ?? []),
		]

		return findBestTimeline({
			durationMs,
			page: page === undefined || page < 0 ? undefined : page + 1,
			multiPage: isMultiPage,
			videoTitle: title,
			points,
			description,
			pinned: pinned.flatMap((item) =>
				item?.content?.message ? [item.content.message] : [],
			),
			hot: (replies?.replies ?? []).flatMap((item) =>
				item?.content?.message ? [item.content.message] : [],
			),
		})
	}, [
		loading,
		durationMs,
		page,
		isMultiPage,
		title,
		points,
		description,
		replies,
	])

	useEffect(() => {
		if (result) onFound(result)
	}, [result, onFound])

	if (result) return null

	const failed =
		details.isError || comments.isError || info.isError || fallback.isError

	return (
		<LookupStatus
			loading={loading}
			retry={
				failed
					? () => {
							if (details.isError) void details.refetch()

							if (comments.isError) void comments.refetch()

							if (info.isError && pageId) void info.refetch()
						}
					: undefined
			}
			message='未找到可靠的曲目时间轴，可以粘贴时间轴或返回手动切分。'
			onPaste={onPaste}
		/>
	)
}

export default function SegmentImport({
	onManual,
	onOpen,
	track,
	durationMs,
	onImport,
}: {
	onManual?: () => void
	onOpen: () => void
	track: Track
	durationMs: number
	onImport: (chapters: Chapter[]) => void
}) {
	const [mode, setMode] = useState<'text' | 'auto'>()
	const [text, setText] = useState('')
	const [preview, setPreview] = useState<Preview>()

	const [error, setError] = useState('')
	const count = preview?.chapters.filter((item) => !item.excluded).length ?? 0
	const confirmed = useRef<Chapter[] | null>(null)
	const { colors } = useTheme()

	function openText() {
		onOpen()
		setMode('text')
	}

	function openAuto() {
		onOpen()
		setMode('auto')
	}

	const menu = useMenuActions(({ add }) => {
		add({ title: '自动识别曲目', onPress: openAuto })
		add({ title: '粘贴时间轴拆分', onPress: openText })
	})

	function change(value: string) {
		setText(value)
		setPreview(undefined)
		setError('')
	}

	async function paste() {
		try {
			const value = await Clipboard.getStringAsync()

			if (value.trim()) change(value)
			else setError('剪贴板里没有文本')
		} catch {
			setError('无法读取剪贴板，请手动粘贴')
		}
	}

	function parse() {
		Keyboard.dismiss()

		try {
			setPreview({ chapters: parseTimeline(text, durationMs) })
			setError('')
		} catch (e) {
			setError(e instanceof Error ? e.message : '时间轴格式错误')
		}
	}

	return (
		<>
			{onManual ? (
				<View style={{ gap: 12, marginTop: 6 }}>
					<View
						style={{
							padding: 20,
							borderRadius: 20,
							gap: 8,
							backgroundColor: colors.elevation.level1,
						}}
					>
						<Text variant='titleLarge'>从视频中拆出歌曲</Text>
						<Text
							variant='bodyMedium'
							style={{ color: colors.onSurfaceVariant }}
						>
							点击后从官方章节、简介和评论中查找时间轴，预览后再导入。
						</Text>
						<Button
							mode='contained'
							icon='playlist-music'
							style={{ marginTop: 8 }}
							contentStyle={{ minHeight: 48 }}
							onPress={openAuto}
						>
							自动识别曲目
						</Button>
					</View>
					<View
						style={{
							backgroundColor: colors.elevation.level1,
							borderRadius: 20,
							overflow: 'hidden',
						}}
					>
						{[
							{ title: '粘贴时间轴', icon: 'content-paste', onPress: openText },
							{ title: '手动切分', icon: 'content-cut', onPress: onManual },
						].map(({ title, icon, onPress }) => (
							<List.Item
								key={title}
								title={title}
								left={(props) => (
									<List.Icon
										{...props}
										icon={icon}
									/>
								)}
								right={(props) => (
									<List.Icon
										{...props}
										icon='chevron-right'
									/>
								)}
								onPress={onPress}
							/>
						))}
					</View>
				</View>
			) : track.source === 'bilibili' ? (
				<MenuView {...menu}>
					<Button
						compact
						icon='playlist-plus'
					>
						导入时间轴
					</Button>
				</MenuView>
			) : (
				<Button
					compact
					icon='text-box-outline'
					onPress={openText}
				>
					粘贴时间轴拆分
				</Button>
			)}
			{mode && (
				<SegmentSheet
					description={
						preview && (
							<View
								style={{ paddingHorizontal: 20, paddingBottom: 10, gap: 4 }}
							>
								<Text variant='titleMedium'>
									{preview.source && preview.source + ' · '}共{' '}
									{preview.chapters.length} 段，导入后替换当前分段
								</Text>
								{preview.source && (
									<Text
										variant='bodyMedium'
										style={{ color: colors.onSurfaceVariant }}
									>
										点击曲目可切换勾选，只保存勾选的片段。
									</Text>
								)}
							</View>
						)
					}
					footer={
						preview
							? (dismiss) => (
									<View
										style={{
											paddingHorizontal: 20,
											paddingTop: 12,
											paddingBottom: 12,
											flexDirection: 'row',
											gap: 12,
											alignItems: 'center',
										}}
									>
										{mode === 'text' && (
											<Button onPress={() => setPreview(undefined)}>
												修改文本
											</Button>
										)}
										<Button
											mode='contained'
											style={{ flex: 1 }}
											contentStyle={{ minHeight: 48 }}
											disabled={!count}
											onPress={() => {
												confirmed.current = preview.chapters
												dismiss()
											}}
										>
											导入 {count} 首
										</Button>
									</View>
								)
							: undefined
					}
					title={mode === 'auto' ? '自动识别曲目' : '粘贴时间轴拆分'}
					onClose={() => {
						if (confirmed.current) onImport(confirmed.current)
						confirmed.current = null
						setPreview(undefined)

						setError('')
						setMode(undefined)
					}}
				>
					{() => {
						if (preview)
							return (
								<ImportPreview
									preview={preview.chapters}
									source={preview.source}
									track={track}
									onChange={(chapters) => setPreview({ ...preview, chapters })}
								/>
							)

						return (
							<>
								{mode === 'text' && (
									<>
										<Text variant='bodyMedium'>
											每行一首，例如「00:00 开场」。支持
											LRC，写明起止时间可保留重叠区间。
										</Text>
										<TextInput
											mode='outlined'
											multiline
											label='时间轴'
											placeholder={
												'00:00 - 03:30 第一首\n03:20 - 07:10 第二首\n07:10 尾声'
											}
											style={{ height: 135 }}
											value={text}
											onChangeText={change}
										/>
										<View
											style={{
												flexDirection: 'row',
												justifyContent: 'space-between',
											}}
										>
											<Button
												icon='content-paste'
												onPress={() => void paste()}
											>
												粘贴
											</Button>
											<Button
												mode='contained-tonal'
												onPress={parse}
											>
												解析预览
											</Button>
										</View>
										{error && (
											<Text style={{ color: colors.error }}>{error}</Text>
										)}
									</>
								)}
								{mode === 'auto' && track.source === 'bilibili' && (
									<AutoImport
										track={track}
										durationMs={durationMs}
										onPaste={openText}
										onFound={setPreview}
									/>
								)}
							</>
						)
					}}
				</SegmentSheet>
			)}
		</>
	)
}

function ImportPreview({
	preview,
	track,
	onChange,
	source,
}: {
	preview: Chapter[]
	track: Track
	onChange: (items: Chapter[]) => void
	source?: string
}) {
	// The preview only changes selection. Compute range warnings once per import.
	const [warnings] = useState(() => {
		const { indices } = findOverlaps(preview, track.duration * 1000)
		const labels = new Map<number, string>()

		for (const index of indices) {
			labels.set(index, overlapDescription(preview, index, preview[index]))
		}

		return labels
	})

	const { colors } = useTheme()

	return (
		<>
			{preview.map((item, index) => {
				const overlap = warnings.get(index)

				return (
					<Pressable
						key={item.startMs + '-' + (index + 1)}
						disabled={!source}
						accessibilityRole={source ? 'checkbox' : 'text'}
						accessibilityState={
							source ? { checked: !item.excluded } : undefined
						}
						onPress={() => {
							const next = preview.slice()
							next[index] = { ...item, excluded: !item.excluded }
							onChange(next)
						}}
						style={{
							flexDirection: 'row',
							alignItems: 'center',
							gap: 10,

							minHeight: 56,
							paddingVertical: 6,
						}}
					>
						{source && (
							<View
								accessibilityElementsHidden
								importantForAccessibility='no-hide-descendants'
							>
								<UniversalCheckbox
									status={item.excluded ? 'unchecked' : 'checked'}
								/>
							</View>
						)}
						<View style={{ flex: 1 }}>
							<Text numberOfLines={2}>
								{index + 1}. {item.title || track.title}
							</Text>
							<Text
								variant='bodySmall'
								style={{ color: colors.onSurfaceVariant }}
							>
								{formatTimestamp(item.startMs, 'second')} –{' '}
								{formatTimestamp(item.endMs, 'second')}
							</Text>
							{!!overlap && (
								<Text
									variant='bodySmall'
									style={{ color: colors.primary }}
								>
									{overlap}
								</Text>
							)}
						</View>
					</Pressable>
				)
			})}
		</>
	)
}
