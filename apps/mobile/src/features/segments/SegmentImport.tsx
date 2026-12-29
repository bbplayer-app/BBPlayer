import * as Clipboard from 'expo-clipboard'
import { useRef, useState } from 'react'
import { Keyboard, View } from 'react-native'
import { Button, Text, TextInput, useTheme } from 'react-native-paper'

import { normalizeChapters } from '@/features/player/utils/chapters'
import {
	useGetMultiPageList,
	useGetWebPlayerInfo,
} from '@/hooks/queries/bilibili/video'
import type { Track } from '@/types/core/media'

import SegmentSheet from './SegmentSheet'
import {
	formatTimestamp,
	overlapDescription,
	parseTimeline,
	type SegmentRange,
} from './timeline'

type Chapter = SegmentRange & { title: string }

function OfficialChapters({
	track,
	durationMs,
	onImport,
}: {
	track: Extract<Track, { source: 'bilibili' }>
	durationMs: number
	onImport: (chapters: Chapter[]) => void
}) {
	const { bvid, cid, isMultiPage } = track.bilibiliMetadata
	const pages = useGetMultiPageList(isMultiPage ? undefined : bvid)
	const resolvedCid = isMultiPage ? (cid ?? undefined) : pages.data?.[0]?.cid
	const info = useGetWebPlayerInfo(bvid, resolvedCid)
	const chapters = normalizeChapters(info.data?.view_points, durationMs / 1000)

	if (!chapters.length) return null

	function importChapters() {
		onImport(
			chapters.map((chapter) => ({
				title: chapter.title,
				startMs: Math.round(chapter.startSeconds * 1000),
				endMs: Math.round(chapter.endSeconds * 1000),
			})),
		)
	}

	return (
		<Button
			compact
			icon='playlist-music'
			onPress={importChapters}
		>
			导入 {chapters.length} 个章节
		</Button>
	)
}

export default function SegmentImport({
	onOpen,
	track,
	durationMs,
	onImport,
}: {
	onOpen: () => void
	track: Track
	durationMs: number
	onImport: (chapters: Chapter[]) => void
}) {
	const [mode, setMode] = useState<'text' | 'chapters'>()
	const [text, setText] = useState('')
	const [preview, setPreview] = useState<Chapter[]>([])
	const [page, setPage] = useState(0)
	const [error, setError] = useState('')
	const confirmed = useRef(false)
	const { colors } = useTheme()

	function change(value: string) {
		setText(value)
		setPreview([])
		setError('')
		setPage(0)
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
			setPreview(parseTimeline(text, durationMs))
			setError('')
			setPage(0)
		} catch (e) {
			setError(e instanceof Error ? e.message : '时间轴格式错误')
		}
	}

	const size = 8

	return (
		<>
			<View
				style={{
					flexDirection: 'row',
					flexWrap: 'wrap',
					flexShrink: 1,
					justifyContent: 'flex-end',
					alignItems: 'center',
					gap: 8,
				}}
			>
				<Button
					compact
					icon='text-box-outline'
					onPress={() => {
						onOpen()
						setMode('text')
					}}
				>
					粘贴时间轴拆分
				</Button>
				{track.source === 'bilibili' && (
					<OfficialChapters
						track={track}
						durationMs={durationMs}
						onImport={(items) => {
							onOpen()
							setPreview(items)
							setMode('chapters')
						}}
					/>
				)}
			</View>
			{mode && (
				<SegmentSheet
					title={mode === 'text' ? '粘贴时间轴拆分' : '官方章节'}
					onClose={() => {
						if (confirmed.current) onImport(preview)
						confirmed.current = false
						setPreview([])
						setPage(0)
						setError('')
						setMode(undefined)
					}}
				>
					{(dismiss) => (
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
							{preview.length > 0 && (
								<>
									<Text variant='titleMedium'>
										共 {preview.length} 首，导入后替换当前分段
									</Text>
									<Button
										mode='contained'
										onPress={() => {
											confirmed.current = true
											dismiss()
										}}
									>
										导入 {preview.length} 首
									</Button>
									{preview
										.slice(page * size, (page + 1) * size)
										.map((item, i) => {
											const index = page * size + i
											const overlap = overlapDescription(preview, index, item)

											return (
												<View key={item.startMs + '-' + (index + 1)}>
													<Text numberOfLines={1}>
														{index + 1}. {item.title || track.title}
													</Text>
													<Text variant='bodySmall'>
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
											)
										})}
									{preview.length > size && (
										<View
											style={{
												flexDirection: 'row',
												justifyContent: 'space-between',
											}}
										>
											<Button
												disabled={!page}
												onPress={() => setPage(page - 1)}
											>
												上一页
											</Button>
											<Button
												disabled={(page + 1) * size >= preview.length}
												onPress={() => setPage(page + 1)}
											>
												下一页
											</Button>
										</View>
									)}
								</>
							)}
						</>
					)}
				</SegmentSheet>
			)}
		</>
	)
}
