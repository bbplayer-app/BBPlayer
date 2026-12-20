import * as Clipboard from 'expo-clipboard'
import type { ImageRef } from 'expo-image'
import { useRouter } from 'expo-router'
import { memo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import {
	Divider,
	Icon,
	Surface,
	Text,
	TouchableRipple,
	useTheme,
} from 'react-native-paper'
import type { IconSource } from 'react-native-paper/lib/typescript/components/Icon'

import Button from '@/components/common/Button'
import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import ExpandableText from '@/components/common/ExpandableText'
import { usePlaylistSidebar } from '@/components/layout/PlaylistDetailLayout'
import { ResumeCard } from '@/features/playlist/resume/ResumeCard'
import type { ResumeCardInfo } from '@/features/playlist/resume/useMultiPageResume'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import toast from '@/utils/toast'

interface PlaylistHeaderProps {
	cover?: string | undefined | ImageRef
	title: string | undefined
	subtitles: string | string[] | undefined // 通常格式： "Author • n Tracks"
	description: string | undefined
	onClickMainButton?: () => void
	mainButtonIcon: IconSource
	linkedPlaylistId?: number
	id: string | number
	mainButtonText?: string
	disableMainButton?: boolean
	mainButtonLoading?: boolean
	secondaryButtonText?: string
	secondaryButtonIcon?: string
	onClickSecondaryButton?: () => void
	disableSecondaryButton?: boolean
	/** 有值时在按钮行下面显示多 P 视频的续播卡片 */
	resumeCard?: ResumeCardInfo
	onClickResume?: () => void
	primaryButtonColor?: string
	primaryButtonTextColor?: string
	secondaryButtonContainerColor?: string
	secondaryButtonIconColor?: string
	collection?: {
		id: number
		title: string
	}
}

/**
 * 可复用的播放列表头部组件。
 */
export const PlaylistHeader = memo(function PlaylistHeader({
	cover,
	title,
	subtitles,
	description,
	onClickMainButton,
	mainButtonIcon,
	mainButtonText,
	linkedPlaylistId,
	id,
	primaryButtonColor,
	primaryButtonTextColor,
	secondaryButtonIconColor,
	collection,
	...props
}: PlaylistHeaderProps) {
	const router = useRouter()
	const { colors } = useTheme()
	const { isCompact } = useResponsiveLayout()
	const sidebar = usePlaylistSidebar()
	const { resumeCard, onClickResume } = props
	const showResumeCard = !!resumeCard && !!onClickResume
	const coverSize = sidebar ? 220 : isCompact ? 88 : 120
	const [showFullTitle, setShowFullTitle] = useState(false)

	if (!title) return null

	return (
		<View style={styles.container}>
			{/* 收藏夹信息 */}
			<View
				style={[
					styles.headerContainer,
					sidebar && styles.sidebarHeaderContainer,
				]}
			>
				<CoverWithPlaceHolder
					id={id}
					cover={cover}
					title={title}
					size={coverSize}
				/>
				<View
					style={[
						styles.headerTextContainer,
						sidebar && styles.sidebarHeaderTextContainer,
					]}
				>
					<TouchableRipple
						onPress={() => setShowFullTitle(!showFullTitle)}
						onLongPress={async () => {
							const result = await Clipboard.setStringAsync(title)

							if (!result) {
								toast.error('复制失败')
							} else {
								toast.success('已复制标题到剪贴板')
							}
						}}
					>
						<Text
							variant='titleLarge'
							style={[styles.title, sidebar && styles.centeredText]}
							numberOfLines={showFullTitle ? undefined : 2}
						>
							{title}
						</Text>
					</TouchableRipple>
					<Text
						variant='bodyMedium'
						style={sidebar && styles.centeredText}
						numberOfLines={Array.isArray(subtitles) ? subtitles.length : 1}
					>
						{Array.isArray(subtitles) ? subtitles.join('\n') : subtitles}
					</Text>
				</View>
			</View>

			{/* 操作按钮 */}
			<View
				style={[
					styles.actionsContainer,
					sidebar && styles.sidebarActionsContainer,
					{ marginBottom: description || showResumeCard ? 0 : 16 },
				]}
			>
				{linkedPlaylistId ? (
					<Button
						mode='contained'
						icon='arrow-right'
						onPress={() =>
							router.navigate({
								pathname: '/playlist/local/[id]',
								params: { id: linkedPlaylistId.toString() },
							})
						}
						testID='playlist-header-main-button'
						buttonColor={primaryButtonColor}
						textColor={primaryButtonTextColor}
					>
						进入播放列表
					</Button>
				) : (
					onClickMainButton && (
						<Button
							mode='contained'
							icon={mainButtonIcon}
							onPress={onClickMainButton}
							disabled={props.disableMainButton}
							loading={props.mainButtonLoading}
							testID='playlist-header-main-button'
							buttonColor={primaryButtonColor}
							textColor={primaryButtonTextColor}
						>
							{mainButtonText ?? '同步到本地'}
						</Button>
					)
				)}
				{props.secondaryButtonText && props.onClickSecondaryButton && (
					<Button
						testID='playlist-header-secondary-button'
						mode='outlined'
						icon={props.secondaryButtonIcon}
						onPress={props.onClickSecondaryButton}
						disabled={props.disableSecondaryButton}
						textColor={secondaryButtonIconColor}
					>
						{props.secondaryButtonText}
					</Button>
				)}
			</View>

			{collection && (
				<Surface
					style={[
						styles.collectionCard,
						{
							backgroundColor: colors.surfaceVariant,
							borderColor: colors.outlineVariant,
						},
					]}
					elevation={0}
				>
					<TouchableRipple
						onPress={() =>
							router.navigate({
								pathname: '/playlist/remote/collection/[id]',
								params: { id: String(collection.id) },
							})
						}
						style={styles.collectionLink}
					>
						<View style={styles.collectionContentRow}>
							<View style={styles.collectionLeadingRow}>
								<View
									style={[
										styles.collectionIconContainer,
										{ backgroundColor: colors.primaryContainer },
									]}
								>
									<Icon
										source='playlist-music'
										size={20}
										color={colors.onPrimaryContainer}
									/>
								</View>
								<View style={styles.collectionTextContainer}>
									<Text
										variant='labelMedium'
										style={{ color: colors.onSurfaceVariant }}
									>
										所属合集
									</Text>
									<Text
										variant='bodyMedium'
										style={{ color: colors.onSurface }}
										numberOfLines={1}
									>
										{collection.title}
									</Text>
								</View>
							</View>
							<Icon
								source='chevron-right'
								size={20}
								color={colors.onSurfaceVariant}
							/>
						</View>
					</TouchableRipple>
				</Surface>
			)}

			{resumeCard && onClickResume && (
				<View
					style={[
						styles.resumeCard,
						sidebar && styles.sidebarResumeCard,
						{ marginBottom: description ? 0 : 16 },
					]}
				>
					<ResumeCard
						info={resumeCard}
						onPress={onClickResume}
						containerColor={props.secondaryButtonContainerColor}
						contentColor={secondaryButtonIconColor}
					/>
				</View>
			)}

			{!!description && (
				<View style={sidebar ? styles.sidebarDescription : styles.description}>
					<ExpandableText
						text={description}
						lines={3}
						expandLabel='展开简介'
						collapseLabel='收起简介'
					/>
				</View>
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
	headerContainer: {
		flexDirection: 'row',
		padding: 16,
		alignItems: 'center',
	},
	sidebarHeaderContainer: {
		flexDirection: 'column',
		paddingHorizontal: 24,
		paddingTop: 24,
		gap: 16,
	},
	headerTextContainer: {
		marginLeft: 16,
		flex: 1,
		justifyContent: 'center',
	},
	sidebarHeaderTextContainer: {
		marginLeft: 0,
		flex: 0,
		alignSelf: 'stretch',
		alignItems: 'center',
		gap: 4,
	},
	centeredText: {
		textAlign: 'center',
	},
	sidebarActionsContainer: {
		justifyContent: 'center',
		marginHorizontal: 24,
	},
	title: {
		fontWeight: 'bold',
	},
	actionsContainer: {
		flexDirection: 'row',
		flexWrap: 'wrap',
		gap: 8,
		alignItems: 'center',
		justifyContent: 'flex-start',
		marginHorizontal: 16,
	},
	resumeCard: {
		marginTop: 12,
		marginHorizontal: 16,
	},
	collectionCard: {
		marginHorizontal: 16,
		marginTop: 12,
		marginBottom: 12,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: 16,
		overflow: 'hidden',
	},
	collectionLink: {
		minHeight: 64,
		paddingVertical: 10,
		paddingHorizontal: 12,
	},
	collectionContentRow: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
	},
	collectionLeadingRow: {
		flex: 1,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
	},
	collectionIconContainer: {
		width: 36,
		height: 36,
		borderRadius: 18,
		alignItems: 'center',
		justifyContent: 'center',
	},
	collectionTextContainer: {
		flex: 1,
		gap: 2,
	},
	sidebarResumeCard: {
		marginHorizontal: 24,
	},
	description: {
		margin: 16,
	},
	sidebarDescription: {
		marginHorizontal: 24,
		marginVertical: 16,
	},
})
