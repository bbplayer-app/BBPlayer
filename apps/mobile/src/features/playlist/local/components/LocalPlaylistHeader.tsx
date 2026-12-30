import { Orpheus } from '@bbplayer/orpheus'
import type { ImageRef } from 'expo-image'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { memo, useCallback, useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import {
	Avatar,
	Divider,
	Text,
	TouchableRipple,
	useTheme,
} from 'react-native-paper'
import Animated, { FadeIn } from 'react-native-reanimated'

import Button from '@/components/common/Button'
import ExpandableText from '@/components/common/ExpandableText'
import IconButton from '@/components/common/IconButton'
import { usePlaylistSidebar } from '@/components/layout/PlaylistDetailLayout'
import { alert } from '@/components/modals/AlertModal'
import type { PlaylistDetail } from '@/features/playlist/local/hooks/usePlaylistDetail'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import { ResumeCard } from '@/features/playlist/resume/ResumeCard'
import { useMultiPageResume } from '@/features/playlist/resume/useMultiPageResume'
import type { PlaylistCollapse } from '@/features/playlist/shared/CollapsingPlaylistHeader'
import { PlaylistHeaderInfo } from '@/features/playlist/shared/PlaylistHeaderInfo'
import { usePlaylistContents } from '@/hooks/queries/db/playlist'
import type { SharedPlaylistMember } from '@/hooks/queries/sharedPlaylistMembers'
import { useModalStore } from '@/hooks/stores/useModalStore'
import { playlistService } from '@/lib/services/playlistService'
import type { Playlist } from '@/types/core/media'
import { toastAndLogError } from '@/utils/error-handling'
import { resolveTrackCover } from '@/utils/imageUrl'
import { getInternalPlayUri } from '@/utils/player'
import { formatDurationToText, formatRelativeTime } from '@/utils/time'

const showDetails = FadeIn.delay(220).duration(160)

interface PlaylistHeaderProps {
	collapse: PlaylistCollapse
	playlist: PlaylistDetail
	onClickPlayAll: (startFromId?: string) => void
	ready: boolean
	store: PlaylistStore
	onClickSync: () => void
	onClickCopyToLocalPlaylist: () => void
	/** 当作者为 bilibili 时触发。可选，未提供时仅视觉提示不响应 */
	onPressAuthor?: (author: NonNullable<Playlist['author']>) => void
	coverRef?: ImageRef | null
	shareMembers?: SharedPlaylistMember[]
	onPressShareMember?: () => void
	primaryButtonColor?: string
	primaryButtonTextColor?: string
	secondaryButtonContainerColor?: string
	secondaryButtonIconColor?: string
}

interface SubtitlePieces {
	isLocal: boolean
	authorName?: string
	authorClickable: boolean
	countText: string
	syncLine?: string // 带“最后同步：xxx”的整行
}

// 三元运算符过于难懂，还是用函数好一些
function buildSubtitlePieces(playlist: PlaylistDetail): SubtitlePieces {
	const isLocal = playlist.type === 'local' || playlist.type === 'dynamic'

	const countRaw =
		playlist.validTrackCount !== undefined &&
		playlist.validTrackCount !== playlist.itemCount
			? `${playlist.itemCount}\u2009首\u2009(\u2009${playlist.itemCount - playlist.validTrackCount}\u2009首失效) `
			: `${playlist.itemCount}\u2009首`

	let countText = `${countRaw}歌曲`

	if (playlist.totalDuration !== undefined) {
		countText += `\u2009•\u2009共\u2009${formatDurationToText(playlist.totalDuration)}`
	}

	const authorName = !isLocal
		? (playlist.author?.name ?? '未知作者')
		: undefined

	const authorClickable =
		!!authorName && !isLocal && playlist.author?.source === 'bilibili'

	const syncLine = !isLocal
		? `最后同步：${
				playlist.lastSyncedAt
					? formatRelativeTime(playlist.lastSyncedAt)
					: '未知'
			}`
		: undefined

	return { isLocal, authorName, authorClickable, countText, syncLine }
}

function LocalResumeCard({
	playlist,
	store,
	ready,
	onClickPlayAll,
	secondaryButtonContainerColor,
	secondaryButtonIconColor,
}: Pick<
	PlaylistHeaderProps,
	| 'playlist'
	| 'store'
	| 'ready'
	| 'onClickPlayAll'
	| 'secondaryButtonContainerColor'
	| 'secondaryButtonIconColor'
>) {
	const sidebar = usePlaylistSidebar()
	const { data: allPlaylistTracks } = usePlaylistContents(playlist.id, ready)
	const { state$ } = store

	// 完整歌单是自定义顺序，也就是同步时的分 P 顺序，按它数第几 P、找下一 P，不受页面排序影响
	const multiPageParts = useMemo(
		() =>
			ready
				? (allPlaylistTracks ?? []).filter(
						(track) => track.source === 'bilibili',
					)
				: [],
		[ready, allPlaylistTracks],
	)

	const { resumePart, isResumePartInPlayer, resumeCard } = useMultiPageResume(
		multiPageParts[0]?.bilibiliMetadata.bvid,
		multiPageParts,
	)

	const handleResume = useCallback(() => {
		if (!resumePart) return

		// 播放器里暂停着的就是这一 P：接着放，不再重新加队列
		if (isResumePartInPlayer) {
			void Orpheus.play()
		} else {
			// 和播放全部一样把整个列表放进队列，从这一 P 开始，后面的分 P 接着放
			onClickPlayAll(resumePart.uniqueKey)
		}

		state$.locateKey.set(resumePart.uniqueKey)
	}, [resumePart, isResumePartInPlayer, onClickPlayAll, state$])

	if (!resumeCard) return null

	return (
		<View style={[styles.resumeCard, sidebar && styles.sidebarResumeCard]}>
			<ResumeCard
				info={resumeCard}
				onPress={handleResume}
				containerColor={secondaryButtonContainerColor}
				contentColor={secondaryButtonIconColor}
			/>
		</View>
	)
}

/**
 * 播放列表头部组件。
 */
export const PlaylistHeader = memo(function PlaylistHeader({
	collapse,
	playlist,
	onClickPlayAll,
	ready,
	store,
	onClickSync,
	onClickCopyToLocalPlaylist,
	onPressAuthor,
	coverRef,
	shareMembers,
	onPressShareMember,
	primaryButtonColor,
	primaryButtonTextColor,
	secondaryButtonContainerColor,
	secondaryButtonIconColor,
}: PlaylistHeaderProps) {
	const sidebar = usePlaylistSidebar()
	const { fromLibrary } = useLocalSearchParams<{ fromLibrary?: string }>()
	const entering = fromLibrary === '1' ? showDetails : undefined
	const router = useRouter()
	const { colors } = useTheme()

	const { isLocal, authorName, authorClickable, countText, syncLine } = useMemo(
		() => buildSubtitlePieces(playlist),
		[playlist],
	)

	let subscriberOwner: SharedPlaylistMember | undefined

	if (shareMembers) {
		subscriberOwner = shareMembers.find((m) => m.role === 'owner')

		if (!subscriberOwner) {
			subscriberOwner = shareMembers[0]
		}
	}

	const onClickDownloadAll = useCallback(async () => {
		const tracksResult = await playlistService.getPlaylistTracks(playlist.id)

		if (tracksResult.isErr()) {
			toastAndLogError(
				'获取播放列表内容失败',
				tracksResult.error,
				'UI.Playlist.Local.Header',
			)

			return
		}

		void Orpheus.multiDownload(
			tracksResult.value
				.filter((item) =>
					item.source === 'bilibili'
						? item.bilibiliMetadata.videoIsValid
						: true,
				)
				.map((t) => {
					const url = getInternalPlayUri(t)

					if (!url) return

					return {
						id: t.uniqueKey,
						title: t.title,
						url: url,
						artist: t.artist?.name,
						artwork: resolveTrackCover(t.uniqueKey, t.coverUrl) ?? undefined,
						duration: t.duration,
					}
				})
				.filter((t) => !!t),
		)
		useModalStore.getState().doAfterModalHostClosed(() => {
			router.navigate('/download')
		})
	}, [playlist.id, router])

	if (!playlist.title) return null

	return (
		<View style={styles.container}>
			{/* 顶部信息 */}
			<PlaylistHeaderInfo
				collapse={collapse}
				playlist={{ ...playlist, coverUrl: coverRef ?? playlist.coverUrl }}
			>
				<Animated.View entering={entering}>
					<Text
						variant='bodySmall'
						style={[styles.subtitle, sidebar && styles.centeredText]}
						numberOfLines={3}
					>
						{isLocal ? (
							<>
								{playlist.shareId && playlist.shareRole && (
									<>
										<Text style={{ color: colors.primary, fontWeight: 'bold' }}>
											{playlist.shareRole === 'owner'
												? '所有者'
												: playlist.shareRole === 'editor'
													? '编辑者'
													: '订阅者'}
										</Text>
										{'\n'}
									</>
								)}
								{countText}
							</>
						) : (
							<>
								{/* 作者名 */}
								{'创建者：'}
								<Text
									testID='playlist-author'
									variant='bodySmall'
									onPress={
										authorClickable && playlist.author
											? () => onPressAuthor?.(playlist.author!)
											: undefined
									}
									style={{
										textDecorationLine: authorClickable ? 'underline' : 'none',
									}}
								>
									{authorName}
								</Text>
								{'\n'}
								{countText}
								{syncLine ? '\n' : ''}
								{syncLine}
							</>
						)}
					</Text>
				</Animated.View>

				{playlist.shareId && shareMembers && shareMembers.length > 0 && (
					<TouchableRipple
						testID='playlist-share-members'
						onPress={
							onPressShareMember && playlist.shareRole !== 'subscriber'
								? onPressShareMember
								: undefined
						}
						style={{
							marginTop: 8,
							alignSelf: sidebar ? 'center' : 'flex-start',
							borderRadius: 16,
						}}
					>
						<View style={styles.shareInfoRow}>
							{playlist.shareRole === 'subscriber' && subscriberOwner ? (
								<>
									<View
										style={[
											styles.avatarWrapper,
											{ borderColor: colors.background },
										]}
									>
										{subscriberOwner.avatarUrl ? (
											<Avatar.Image
												size={24}
												source={{ uri: subscriberOwner.avatarUrl }}
											/>
										) : (
											<Avatar.Text
												size={24}
												label={subscriberOwner.name.slice(0, 1)}
											/>
										)}
									</View>
									<Text
										variant='bodySmall'
										style={{
											marginLeft: 6,
											color: colors.onSurfaceVariant,
										}}
									>
										{subscriberOwner.name}
									</Text>
								</>
							) : (
								<>
									{shareMembers.slice(0, 3).map((member, index) => (
										<View
											key={member.accountId}
											style={[
												styles.avatarWrapper,
												{
													marginLeft: index === 0 ? 0 : -8,
													zIndex: 5 - index,
													borderColor: colors.background,
												},
											]}
										>
											{member.avatarUrl ? (
												<Avatar.Image
													size={24}
													source={{ uri: member.avatarUrl }}
												/>
											) : (
												<Avatar.Text
													size={24}
													label={member.name.slice(0, 1)}
												/>
											)}
										</View>
									))}
									{shareMembers.length > 5 && (
										<View
											style={[
												styles.avatarWrapper,
												{
													marginLeft: -8,
													zIndex: 0,
													borderColor: colors.background,
													backgroundColor: colors.surfaceVariant,
													width: 28,
													height: 28,
													justifyContent: 'center',
													alignItems: 'center',
												},
											]}
										>
											<Text
												variant='labelSmall'
												style={{ fontSize: 10 }}
											>
												+{shareMembers.length - 3}
											</Text>
										</View>
									)}
									<Text
										variant='bodySmall'
										style={{
											marginLeft: 6,
											color: colors.onSurfaceVariant,
										}}
									>
										{shareMembers.length} 位协作者
									</Text>
								</>
							)}
						</View>
					</TouchableRipple>
				)}
			</PlaylistHeaderInfo>
			{/* 操作按钮 */}
			<Animated.View
				entering={entering}
				style={[
					styles.actionsContainer,
					sidebar && styles.sidebarActionsContainer,
				]}
			>
				<View
					style={[styles.actionButtons, sidebar && styles.sidebarActionButtons]}
				>
					<Button
						mode='contained'
						icon='play'
						style={sidebar && styles.sidebarPlayAll}
						onPress={() => onClickPlayAll()}
						testID='playlist-play-all'
						buttonColor={primaryButtonColor}
						textColor={primaryButtonTextColor}
					>
						播放全部
					</Button>

					{playlist.type !== 'local' && playlist.type !== 'dynamic' && (
						<IconButton
							mode='contained'
							icon='sync'
							size={20}
							onPress={onClickSync}
							testID='playlist-sync'
							containerColor={secondaryButtonContainerColor}
							iconColor={secondaryButtonIconColor}
						/>
					)}

					<IconButton
						mode='contained'
						icon='content-copy'
						size={20}
						onPress={onClickCopyToLocalPlaylist}
						testID='playlist-copy'
						containerColor={secondaryButtonContainerColor}
						iconColor={secondaryButtonIconColor}
					/>
					<IconButton
						mode='contained'
						icon='download'
						size={20}
						onPress={() =>
							alert(
								'下载全部？',
								'是否要下载该播放列表内的全部歌曲？（已下载过的不会重新下载）',
								[
									{
										text: '取消',
									},
									{
										text: '确定',
										onPress: onClickDownloadAll,
									},
								],
								{ cancelable: true },
							)
						}
						testID='playlist-download'
						containerColor={secondaryButtonContainerColor}
						iconColor={secondaryButtonIconColor}
					/>
				</View>
			</Animated.View>

			{playlist.type === 'multi_page' && (
				<LocalResumeCard
					playlist={playlist}
					store={store}
					ready={ready}
					onClickPlayAll={onClickPlayAll}
					secondaryButtonContainerColor={secondaryButtonContainerColor}
					secondaryButtonIconColor={secondaryButtonIconColor}
				/>
			)}

			{!playlist.description && <View style={{ height: 16 }} />}

			{/* 描述 */}
			{!!playlist.description && (
				<Animated.View
					entering={entering}
					style={sidebar ? styles.sidebarDescription : styles.description}
				>
					<ExpandableText
						text={playlist.description}
						lines={3}
						expandLabel='展开简介'
						collapseLabel='收起简介'
					/>
				</Animated.View>
			)}

			{!sidebar && <Divider />}
		</View>
	)
})

const styles = StyleSheet.create({
	container: {
		position: 'relative',
		flexDirection: 'column',
	},
	centeredText: {
		textAlign: 'center',
	},
	subtitle: {
		fontWeight: '100',
		lineHeight: 18,
	},
	shareInfoRow: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	avatarWrapper: {
		borderWidth: 2,
		borderRadius: 16,
	},
	actionsContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'flex-start',
		marginHorizontal: 16,
	},
	actionButtons: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 8,
		alignItems: 'center',
	},
	sidebarActionsContainer: {
		marginHorizontal: 24,
	},
	sidebarActionButtons: {
		flex: 1,
		justifyContent: 'center',
	},
	resumeCard: {
		marginTop: 12,
		marginHorizontal: 16,
	},
	sidebarResumeCard: {
		marginHorizontal: 24,
	},
	sidebarPlayAll: {
		width: '100%',
	},
	description: {
		margin: 16,
	},
	sidebarDescription: {
		marginHorizontal: 24,
		marginVertical: 16,
	},
})
