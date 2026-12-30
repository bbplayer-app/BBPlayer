import { uuid } from 'expo'
import { Directory, File, Paths } from 'expo-file-system'
import { useRef, useState } from 'react'
import { Pressable, View } from 'react-native'
import {
	Button,
	Divider,
	Switch,
	Text,
	TextInput,
	useTheme,
} from 'react-native-paper'
import { useStore } from 'zustand'

import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import { MenuView } from '@/components/common/FunctionalMenu'
import { useMenuActions } from '@/hooks/ui/useMenuActions'
import { pickImage } from '@/utils/pickImage'

import SegmentSheet from './SegmentSheet'
import {
	adjustRange,
	overlapDescription,
	formatTimestamp,
	readTimeInput,
	type SegmentRange,
} from './timeline'
import type { useCuts } from './useCuts'
import type { PreviewStatus } from './useSegmentPreview'

export default function PieceEditor({
	cuts,
	duration,
	status,
	originalCover,
	onDelete,
	preview,
	close,
}: {
	cuts: ReturnType<typeof useCuts>
	duration: number
	status: PreviewStatus
	originalCover?: string | null
	onDelete: () => void
	preview: (range: SegmentRange) => void
	close: () => void
}) {
	const active = useStore(
		status,
		(state) => state.active && state.kind === 'range',
	)

	const loading = useStore(
		status,
		(state) => state.loading && state.kind === 'range',
	)

	const { pieces, cursor } = cuts
	const index = useStore(cursor, (state) => state.index)
	const piece = pieces[index]
	const { colors } = useTheme()
	const [title, setTitle] = useState(piece.title)
	const [artist, setArtist] = useState(piece.artistName)
	const [cover, setCover] = useState(piece.coverUrl ?? '')
	const [editingLink, setEditingLink] = useState(false)
	const [link, setLink] = useState('')
	const [start, setStart] = useState(formatTimestamp(piece.startMs))
	const [end, setEnd] = useState(formatTimestamp(piece.endMs))

	const [independent, setIndependent] = useState(
		() => piece.independent || !!overlapDescription(pieces, index, piece),
	)

	const [error, setError] = useState('')
	const [saving, setSaving] = useState(false)
	const action = useRef<() => void>(undefined)

	const range = {
		startMs: readTimeInput(start, piece.startMs),
		endMs: readTimeInput(end, piece.endMs),
	}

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
			setError('此调整会覆盖相邻曲目，请关闭「联动相邻曲目」')

			return false
		}

		setError('')

		return true
	}

	function changeCover(value: string) {
		setCover(value)
		setEditingLink(false)
		setError('')
	}

	async function chooseCover() {
		try {
			const uri = await pickImage()

			if (uri) changeCover(uri)
		} catch {
			setError('读取封面失败，请重试')
		}
	}

	const coverMenu = useMenuActions([
		{ title: '从相册选择', onPress: () => void chooseCover() },
		{
			title: '粘贴图片链接',
			onPress: () => {
				if (!editingLink) setLink(/^https?:/i.test(cover) ? cover : '')
				setEditingLink(true)
			},
		},
		{ title: '恢复原曲封面', onPress: () => changeCover(originalCover ?? '') },
	])

	async function apply(dismiss: () => void) {
		if (!valid() || saving) return

		if (!title.trim()) {
			setError('请填写标题')

			return
		}

		let coverUrl = (editingLink ? link : cover).trim() || null

		if (editingLink && (!coverUrl || !/^https?:\/\/[^\s/]+/i.test(coverUrl))) {
			setError('请输入有效的图片链接')

			return
		}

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
			saving={saving}
			onDone={(dismiss) => void apply(dismiss)}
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
						<MenuView {...coverMenu}>
							<Button icon='image-outline'>更换封面</Button>
						</MenuView>
					</View>
					{editingLink && (
						<TextInput
							mode='outlined'
							label='图片链接'
							autoFocus
							autoCorrect={false}
							autoCapitalize='none'
							keyboardType='url'
							value={link}
							onChangeText={setLink}
							right={
								<TextInput.Icon
									icon='close'
									accessibilityLabel='取消修改链接'
									onPress={() => changeCover(cover)}
								/>
							}
						/>
					)}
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
					{pieces.length > 1 && (
						<Pressable
							accessibilityRole='switch'
							accessibilityLabel='联动相邻曲目'
							accessibilityState={{ checked: !independent }}
							onPress={() => {
								setIndependent(!independent)
								setError('')
							}}
							style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
						>
							<View style={{ flex: 1 }}>
								<Text variant='titleSmall'>联动相邻曲目</Text>
								<Text
									variant='bodySmall'
									style={{ color: colors.onSurfaceVariant }}
								>
									{independent
										? '只改本首，允许与其他曲目重叠'
										: '调整时间时，相邻曲目会随之调整'}
								</Text>
							</View>
							<View
								pointerEvents='none'
								accessible={false}
								importantForAccessibility='no-hide-descendants'
								accessibilityElementsHidden
							>
								<Switch value={!independent} />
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
					<Button
						mode='contained-tonal'
						loading={loading}
						icon={active ? 'stop' : 'play'}
						onPress={() => {
							if (active || valid()) preview(range)
						}}
					>
						{active ? '停止试听' : '试听此段'}
					</Button>
					{pieces.length > 1 && (
						<>
							<Divider />
							<View
								style={{
									flexDirection: 'row',
									justifyContent: 'space-evenly',
									flexWrap: 'wrap',
								}}
							>
								{index > 0 && (
									<Button
										disabled={saving}
										onPress={() => {
											action.current = () => cuts.remove(true)
											dismiss()
										}}
									>
										合并到上一首
									</Button>
								)}
								<Button
									disabled={saving}
									textColor={colors.error}
									onPress={() => {
										action.current = onDelete
										dismiss()
									}}
								>
									移除此段
								</Button>
							</View>
						</>
					)}
				</>
			)}
		</SegmentSheet>
	)
}
