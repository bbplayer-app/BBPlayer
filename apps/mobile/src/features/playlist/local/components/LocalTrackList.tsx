import { TvFocusScope } from '@bbplayer/native'
import { DownloadState } from '@bbplayer/orpheus'
import { Icon as ExpoIcon, Host } from '@expo/ui'
import type { LegendListRef } from '@legendapp/list/react-native'
import {
	AnimatedLegendList,
	type AnimatedLegendListProps,
} from '@legendapp/list/reanimated'
import { useValue } from '@legendapp/state/react'
import { TrueSheet } from '@lodev09/react-native-true-sheet'
import type { RefObject } from 'react'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import type { ScrollViewInstance } from 'react-native'
import { ScrollView, StyleSheet, View } from 'react-native'
import SquircleView from 'react-native-fast-squircle'
import {
	Divider,
	List,
	Text,
	TouchableRipple,
	useTheme,
} from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import CoverWithPlaceHolder from '@/components/common/CoverWithPlaceHolder'
import { usePlaylistDownloadStatus } from '@/features/playlist/local/hooks/usePlaylistData'
import type { PlaylistStore } from '@/features/playlist/local/stores/playlistStore'
import useHasCurrentTrack from '@/hooks/player/useHasCurrentTrack'
import usePreventRemove from '@/hooks/router/usePreventRemove'
import { useDeferredSheetAction } from '@/hooks/ui/useDeferredSheetAction'
import { LIST_ITEM_COVER_SIZE } from '@/theme/dimensions'
import type { Playlist, Track } from '@/types/core/media'
import type { ListRenderItemInfoWithExtraData } from '@/types/legendlist'
import * as Haptics from '@/utils/haptics'
import { resolveTrackCover } from '@/utils/imageUrl'

import type { TrackMenuItem } from './LocalPlaylistItem'
import { TrackListItem } from './LocalPlaylistItem'

interface LocalTrackListProps extends Omit<
	AnimatedLegendListProps<Track>,
	'data' | 'renderItem' | 'extraData'
> {
	/** 要显示的本地曲目数组 */
	tracks: Track[]
	/** 所属的播放列表信息 */
	playlist: Playlist
	/** 点击曲目时的处理函数 */
	handleTrackPress: (track: Track, playableOfflineKeys?: Set<string>) => void
	/** 生成曲目菜单项的函数 */
	trackMenuItems: (
		track: Track,
		downloadState?: DownloadState,
	) => TrackMenuItem[]
	/** 多选状态管理 */
	store: PlaylistStore
	/** 列表引用 */
	listRef?: RefObject<LegendListRef | null>
	/** 是否还有下一页数据（可选） */
	hasNextPage?: boolean
	/** 是否正在获取下一页数据（可选） */
	isFetchingNextPage?: boolean
	/** 数据是否已过期，如果为 true，列表项会显示半透明（可选） */
	isStale?: boolean
	/** 当前设备是否处于无网络离线状态 */
	isOffline?: boolean
	downloadStatusKeys: string[]
	/** 是否处于搜索状态 */
	isSearching?: boolean
	/** 在 selectMode 下长按拖拽把手时触发 */
	onDragStart?: (trackIndex: number, trackId: number, absoluteY: number) => void
	/** 手指在拖拽过程中持续移动时触发 */
	onDragUpdate?: (absoluteY: number) => void
	/** 手指抬起或手势取消时触发 */
	onDragEnd?: (canceled: boolean) => void
}

type RowActions = Pick<
	LocalTrackListProps,
	| 'store'
	| 'playlist'
	| 'handleTrackPress'
	| 'isSearching'
	| 'onDragStart'
	| 'onDragUpdate'
	| 'onDragEnd'
> & {
	handleMenuPress: (track: Track, downloadState?: DownloadState) => void
	isReadOnly: boolean
}

type RowData = RowActions &
	Pick<LocalTrackListProps, 'isStale' | 'isOffline'> &
	ReturnType<typeof usePlaylistDownloadStatus>

function TrackDivider() {
	return <Divider />
}

function InsertionLine({
	store,
	index,
}: {
	store: PlaylistStore
	index: number
}) {
	const { colors } = useTheme()
	const visible = useValue(() => store.state$.insertAfterIndex.get() === index)

	if (!visible) return null

	return (
		<View
			pointerEvents='none'
			style={{
				position: 'absolute',
				left: 8,
				right: 8,
				...(index === -1 ? { top: 0 } : { bottom: 0 }),
				height: 2,
				backgroundColor: colors.primary,
			}}
		/>
	)
}

const PlaylistRow = memo(function PlaylistRow({
	item,
	index,
	store,
	playlist,
	downloadState,
	handleTrackPress,
	handleMenuPress,
	isSearching,
	isReadOnly,
	onDragStart,
	onDragUpdate,
	onDragEnd,
}: RowActions & { item: Track; index: number; downloadState?: DownloadState }) {
	// LegendList 会复用行，订阅随当前曲目切换。
	const isSelected = useValue(store.state$.selected[item.id])
	const selectMode = useValue(store.state$.selecting)

	const play = useCallback(
		() => handleTrackPress(item),
		[handleTrackPress, item],
	)

	const menu = useCallback(
		() => handleMenuPress(item, downloadState),
		[handleMenuPress, item, downloadState],
	)

	const beginDrag = useCallback(
		(absoluteY: number) => onDragStart?.(index, item.id, absoluteY),
		[onDragStart, index, item.id],
	)

	const toggle = useCallback(
		(id: number) => {
			void Haptics.performHaptics(Haptics.AndroidHaptics.Clock_Tick)
			store.toggleSelection(id)
		},
		[store],
	)

	const enter = useCallback(
		(id: number) => {
			void Haptics.performHaptics(Haptics.AndroidHaptics.Long_Press)
			store.enterSelection(id)
		},
		[store],
	)

	return (
		<TrackListItem
			index={index}
			data={item}
			playlist={playlist}
			onTrackPress={play}
			onMenuPress={menu}
			onDragStart={isReadOnly || !onDragStart ? undefined : beginDrag}
			onDragUpdate={isReadOnly ? undefined : onDragUpdate}
			onDragEnd={isReadOnly ? undefined : onDragEnd}
			disabled={
				item.source === 'bilibili' && !item.bilibiliMetadata.videoIsValid
			}
			toggleSelected={toggle}
			enterSelectMode={enter}
			isSelected={!!isSelected}
			selectMode={selectMode}
			isSearching={isSearching}
			downloadState={downloadState}
			isReadOnly={isReadOnly}
		/>
	)
})

function renderItem({
	item,
	index,
	extraData,
}: ListRenderItemInfoWithExtraData<Track, RowData>) {
	const {
		downloadStatus,
		isOffline,
		playableOfflineKeys,
		isStale,
		...actions
	} = extraData

	const offline =
		isOffline && playableOfflineKeys && !playableOfflineKeys.has(item.uniqueKey)

	return (
		<>
			{index === 0 && actions.onDragStart && (
				<InsertionLine
					store={actions.store}
					index={-1}
				/>
			)}
			<View style={{ opacity: isStale || offline ? 0.4 : 1 }}>
				<PlaylistRow
					{...actions}
					item={item}
					index={index}
					downloadState={downloadStatus?.[item.uniqueKey]}
				/>
			</View>
			{actions.onDragStart && (
				<InsertionLine
					store={actions.store}
					index={index}
				/>
			)}
		</>
	)
}

const HighFreqButton = ({
	item,
	onDismiss,
}: {
	item: TrackMenuItem
	onDismiss: (action: () => void) => void
}) => {
	const theme = useTheme()

	return (
		<SquircleView
			style={{
				borderRadius: 16,
				overflow: 'hidden',
				backgroundColor: theme.colors.elevation.level2,
				flex: 1,
				marginHorizontal: 4,
			}}
			cornerSmoothing={0.6}
		>
			<TouchableRipple
				testID={item.testID}
				onPress={() => {
					onDismiss(item.onPress)
				}}
				style={{ flex: 1 }}
			>
				<View
					style={{
						alignItems: 'center',
						justifyContent: 'center',
						paddingVertical: 16,
						height: 80,
					}}
				>
					<Host matchContents>
						<ExpoIcon
							name={item.leadingIcon}
							size={28}
							color={theme.colors.onSurface}
						/>
					</Host>
					<Text
						variant='labelMedium'
						style={{ marginTop: 8 }}
						numberOfLines={1}
					>
						{item.title}
					</Text>
				</View>
			</TouchableRipple>
		</SquircleView>
	)
}

export function LocalTrackList({
	tracks,
	playlist,
	handleTrackPress: playTrack,
	trackMenuItems,
	store,
	ListHeaderComponent,
	onEndReached,
	isFetchingNextPage,
	hasNextPage,
	isStale,
	isOffline = false,
	downloadStatusKeys,
	isSearching,
	listRef,
	onDragStart,
	onDragUpdate,
	onDragEnd,
	ListFooterComponent,
	...legendListProps
}: LocalTrackListProps) {
	const { downloadStatus, playableOfflineKeys } = usePlaylistDownloadStatus(
		downloadStatusKeys,
		tracks,
		isOffline,
	)

	const handleTrackPress = useCallback(
		(track: Track) => playTrack(track, playableOfflineKeys),
		[playTrack, playableOfflineKeys],
	)

	const haveTrack = useHasCurrentTrack()
	const insets = useSafeAreaInsets()
	const theme = useTheme()

	const isReadOnly =
		playlist.shareRole === 'subscriber' || playlist.type === 'dynamic'

	const sheetRef = useRef<TrueSheet>(null)
	const menuScrollViewRef = useRef<ScrollViewInstance>(null)
	const [menuSheetMounted, setMenuSheetMounted] = useState(false)
	const { deferAction, runPendingAction } = useDeferredSheetAction()

	const [menuState, setMenuState] = useState<{
		visible: boolean
		track: Track | null
		downloadState?: DownloadState
	}>({
		visible: false,
		track: null,
		downloadState: undefined,
	})

	const setMenuSheetRef = useCallback((sheet: TrueSheet | null) => {
		sheetRef.current = sheet

		if (sheet) {
			sheet.present().catch(() => {
				setMenuState((prev) => ({ ...prev, visible: false }))
			})
		}
	}, [])

	const handleMenuPress = useCallback(
		(track: Track, downloadState?: DownloadState) => {
			setMenuState({ visible: true, track, downloadState })

			if (sheetRef.current) {
				sheetRef.current?.present().catch(() => {
					setMenuState((prev) => ({ ...prev, visible: false }))
				})

				return
			}

			setMenuSheetMounted(true)
		},
		[],
	)

	const dismissMenu = useCallback(
		(action?: () => void) => {
			if (action) deferAction(action)
			sheetRef.current?.dismiss().catch(() => {
				// ignore error
			})
		},
		[deferAction],
	)

	const { highFreqItems, normalItems } = (() => {
		if (!menuState.track) return { highFreqItems: [], normalItems: [] }
		const allItems = trackMenuItems(menuState.track, menuState.downloadState)

		return {
			highFreqItems: allItems.filter((i) => i.isHighFreq),
			normalItems: allItems.filter((i) => !i.isHighFreq),
		}
	})()

	const keyExtractor = useCallback((item: Track) => String(item.id), [])

	const extraData = useMemo<RowData>(
		() => ({
			store,
			handleTrackPress,
			handleMenuPress,
			playlist,
			downloadStatus,
			isStale,
			isOffline,
			playableOfflineKeys,
			isSearching,
			onDragStart,
			onDragUpdate,
			onDragEnd,
			isReadOnly,
		}),
		[
			store,
			handleTrackPress,
			handleMenuPress,
			playlist,
			downloadStatus,
			isStale,
			isOffline,
			playableOfflineKeys,
			isSearching,
			onDragStart,
			onDragUpdate,
			onDragEnd,
			isReadOnly,
		],
	)

	usePreventRemove(menuState.visible, () => {
		setMenuState({ visible: false, track: null, downloadState: undefined })
		sheetRef.current?.dismiss().catch(() => {
			// ignore error
		})
	})

	return (
		<>
			<AnimatedLegendList
				ref={listRef}
				data={tracks}
				renderItem={renderItem}
				extraData={extraData}
				recycleItems
				ItemSeparatorComponent={TrackDivider}
				ListHeaderComponent={ListHeaderComponent}
				keyExtractor={keyExtractor}
				contentContainerStyle={{
					pointerEvents: menuState.visible ? 'none' : 'auto',
					paddingBottom: haveTrack ? 70 + insets.bottom : insets.bottom,
				}}
				showsVerticalScrollIndicator={false}
				ListFooterComponent={
					(isFetchingNextPage ? (
						<View style={styles.footerLoadingContainer}>
							<ActivityIndicator size='small' />
						</View>
					) : hasNextPage ? (
						<Text
							variant='titleMedium'
							style={styles.footerReachedEnd}
						>
							•
						</Text>
					) : null) ?? ListFooterComponent
				}
				onEndReached={onEndReached}
				onEndReachedThreshold={0.8}
				{...legendListProps}
			/>
			{menuSheetMounted && (
				<TrueSheet
					ref={setMenuSheetRef}
					detents={['auto']}
					cornerRadius={24}
					backgroundColor={theme.colors.elevation.level1}
					style={{ flex: 1 }}
					onDidDismiss={() => {
						setMenuState((prev) => ({ ...prev, visible: false }))
						runPendingAction()
					}}
					scrollableRef={menuScrollViewRef}
				>
					<TvFocusScope style={{ flex: 1 }}>
						<ScrollView
							ref={menuScrollViewRef}
							style={{ marginTop: 32, flex: 1 }}
						>
							{menuState.track && (
								<>
									<View style={{ paddingHorizontal: 16, paddingBottom: 8 }}>
										<View
											style={{
												flexDirection: 'row',
												gap: 8,
												alignItems: 'center',
											}}
										>
											<CoverWithPlaceHolder
												id={menuState.track.id}
												cover={
													menuState.downloadState === DownloadState.COMPLETED
														? resolveTrackCover(
																menuState.track.uniqueKey,
																menuState.track.coverUrl,
															)
														: menuState.track.coverUrl
												}
												title={menuState.track.title}
												size={LIST_ITEM_COVER_SIZE}
											/>
											<View style={{ flex: 1, flexDirection: 'column' }}>
												<Text variant='titleMedium'>
													{menuState.track.title}
												</Text>
												<Text
													variant='bodySmall'
													style={{ opacity: 0.6 }}
													numberOfLines={1}
												>
													{menuState.track.artist?.name ?? '未知艺术家'}
												</Text>
											</View>
										</View>
										<Divider style={{ marginTop: 12 }} />
										{highFreqItems.length > 0 && (
											<View
												style={{
													flexDirection: 'row',
													paddingBottom: 12,
													paddingTop: 16,
													width: '100%',
												}}
											>
												{highFreqItems.map((item, index) => (
													<HighFreqButton
														// oxlint-disable-next-line react/no-array-index-key
														key={index}
														item={item}
														onDismiss={dismissMenu}
													/>
												))}
											</View>
										)}
									</View>

									{normalItems.map((menuItem, index) => (
										<List.Item
											testID={menuItem.testID}
											// oxlint-disable-next-line react/no-array-index-key
											key={index}
											title={menuItem.title}
											titleStyle={
												menuItem.danger ? { color: theme.colors.error } : {}
											}
											left={(props) =>
												menuItem.leadingIcon ? (
													<View
														style={[
															props.style,
															{
																width: 40,
																height: 40,
																alignItems: 'center',
																justifyContent: 'center',
															},
														]}
														pointerEvents='none'
													>
														<Host matchContents>
															<ExpoIcon
																name={menuItem.leadingIcon}
																size={24}
																color={
																	menuItem.danger
																		? theme.colors.error
																		: theme.colors.onSurface
																}
															/>
														</Host>
													</View>
												) : null
											}
											onPress={() => {
												dismissMenu(menuItem.onPress)
											}}
										/>
									))}
								</>
							)}
						</ScrollView>
					</TvFocusScope>
				</TrueSheet>
			)}
		</>
	)
}

const styles = StyleSheet.create({
	footerLoadingContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'center',
		padding: 16,
	},
	footerReachedEnd: {
		textAlign: 'center',
		paddingTop: 10,
	},
})
