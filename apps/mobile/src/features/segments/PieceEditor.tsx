import { uuid } from 'expo'
import { Directory, File, Paths } from 'expo-file-system'
import { useRef, useState } from 'react'
import { Pressable, View } from 'react-native'
import { Button, Switch, Text, TextInput, useTheme } from 'react-native-paper'
import { useStore } from 'zustand'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import { pickImage } from '@/utils/pickImage'

import SegmentSheet from './SegmentSheet'
import {
	adjustRange,
	overlapDescription,
	formatTimestamp,
	parseTimestamp,
	type SegmentRange,
} from './timeline'
import type { useCuts } from './useCuts'

export default function PieceEditor({
	cuts,
	duration,
	active,
	preview,
	close,
}: {
	cuts: ReturnType<typeof useCuts>
	duration: number
	active: boolean
	preview: (range: SegmentRange) => void
	close: () => void
}) {
	const { pieces, cursor } = cuts
	const index = useStore(cursor, (state) => state.index)
	const piece = pieces[index]
	const { colors } = useTheme()
	const [title, setTitle] = useState(piece.title)
	const [artist, setArtist] = useState(piece.artistName)
	const [cover, setCover] = useState(piece.coverUrl ?? '')
	const [start, setStart] = useState(formatTimestamp(piece.startMs))
	const [end, setEnd] = useState(formatTimestamp(piece.endMs))

	const [independent, setIndependent] = useState(
		() => piece.independent || !!overlapDescription(pieces, index, piece),
	)

	const [error, setError] = useState('')
	const [saving, setSaving] = useState(false)
	const action = useRef<() => void>(undefined)
	const range = { startMs: parseTimestamp(start), endMs: parseTimestamp(end) }

	const overlap = independent ? overlapDescription(pieces, index, range) : ''

	function valid() {
		if (
			!(
				range.startMs >= 0 &&
				range.endMs > range.startMs &&
				range.endMs <= duration
			)
		) {
			setError(
				'请输入有效的起止时间，结束时间不能超过 ' + formatTimestamp(duration),
			)

			return false
		}

		if (!adjustRange(pieces, index, range, duration, independent)) {
			setError('此调整会覆盖相邻曲目，请开启「独立调整区间」')

			return false
		}

		setError('')

		return true
	}

	async function chooseCover() {
		try {
			const uri = await pickImage()

			if (uri) setCover(uri)
		} catch {
			setError('读取封面失败，请重试')
		}
	}

	async function apply(dismiss: () => void) {
		if (!valid() || saving) return

		if (!title.trim()) {
			setError('请填写标题')

			return
		}

		let coverUrl = cover.trim() || null

		if (coverUrl?.startsWith('file:') && coverUrl !== piece.coverUrl) {
			setSaving(true)

			try {
				const source = new File(coverUrl)
				const dir = new Directory(Paths.document, 'covers', 'tracks')
				dir.create({ intermediates: true, idempotent: true })
				const file = new File(dir, uuid.v4() + source.extension)
				await source.copy(file)
				coverUrl = file.uri
			} catch {
				setError('保存封面失败，请重新选择')
				setSaving(false)

				return
			}
		}

		action.current = () =>
			cuts.edit(
				{
					...range,
					title: title.trim(),
					artistName: artist.trim(),
					coverUrl,
				},
				independent,
			)
		dismiss()
	}

	return (
		<SegmentSheet
			title={'编辑第 ' + (index + 1) + ' 首'}
			onClose={() => {
				close()
				action.current?.()
			}}
		>
			{(dismiss) => (
				<>
					<View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
						<CoverWithPlaceHolder
							id={index}
							title={title}
							cover={cover}
							size={64}
						/>
						<Button
							icon='image-outline'
							onPress={() => void chooseCover()}
						>
							更换封面
						</Button>
					</View>
					<TextInput
						mode='outlined'
						label='标题'
						value={title}
						onChangeText={setTitle}
					/>
					<TextInput
						mode='outlined'
						label='歌手'
						value={artist}
						onChangeText={setArtist}
					/>
					<TextInput
						mode='outlined'
						label='封面地址'
						autoCapitalize='none'
						value={cover}
						onChangeText={setCover}
					/>
					{pieces.length > 1 && (
						<Pressable
							accessibilityRole='switch'
							accessibilityLabel='独立调整区间'
							accessibilityState={{ checked: independent }}
							onPress={() => {
								setIndependent(!independent)
								setError('')
							}}
							style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
						>
							<View style={{ flex: 1 }}>
								<Text variant='titleSmall'>独立调整区间</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									{independent
										? '只改本首，允许与其他曲目重叠'
										: '调整起止时间会联动相邻曲目'}
								</Text>
							</View>
							<View
								pointerEvents='none'
								accessible={false}
								importantForAccessibility='no-hide-descendants'
								accessibilityElementsHidden
							>
								<Switch value={independent} />
							</View>
						</Pressable>
					)}
					<View style={{ flexDirection: 'row', gap: 10 }}>
						<TextInput
							mode='outlined'
							style={{ flex: 1 }}
							label='开始'
							value={start}
							onChangeText={setStart}
						/>
						<TextInput
							mode='outlined'
							style={{ flex: 1 }}
							label='结束'
							value={end}
							onChangeText={setEnd}
						/>
					</View>
					{!!overlap && (
						<Text
							variant='bodySmall'
							style={{ color: colors.primary }}
						>
							{overlap}
						</Text>
					)}
					{error && <Text style={{ color: colors.error }}>{error}</Text>}
					<View
						style={{ flexDirection: 'row', justifyContent: 'space-between' }}
					>
						<Button
							icon={active ? 'stop' : 'play'}
							onPress={() => {
								if (active || valid()) preview(range)
							}}
						>
							{active ? '停止试听' : '试听此段'}
						</Button>
						<Button
							mode='contained'
							disabled={saving}
							loading={saving}
							onPress={() => void apply(dismiss)}
						>
							完成
						</Button>
					</View>
					{index > 0 && (
						<Button
							onPress={() => {
								action.current = () => cuts.remove(true)
								dismiss()
							}}
						>
							合并到上一首
						</Button>
					)}
					{pieces.length > 1 && (
						<Button
							textColor={colors.error}
							onPress={() => {
								action.current = () => cuts.remove(false)
								dismiss()
							}}
						>
							删除此段
						</Button>
					)}
				</>
			)}
		</SegmentSheet>
	)
}
