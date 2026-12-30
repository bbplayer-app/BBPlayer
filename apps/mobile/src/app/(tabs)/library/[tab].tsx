import Icon from '@react-native-vector-icons/material-design-icons'
import { useIsFocused, useLocalSearchParams } from 'expo-router'
import { useEffect, useState, useTransition } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { SharedTransitionBoundary } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { SceneMap, TabBar, TabView } from 'react-native-tab-view'

import NativeTabPage from '@/components/NativeTabPage'
import SkinAppbarBackground from '@/components/navigation/SkinAppbarBackground'
import CollectionListComponent from '@/features/library/collection/CollectionList'
import FavoriteFolderListComponent from '@/features/library/favorite/FavoriteFolderList'
import LocalPlaylistListComponent from '@/features/library/local/LocalPlaylistList'
import MultiPageVideosListComponent from '@/features/library/multipage/MultiPageVideosList'
import { YearInReviewBanner } from '@/features/yearInReview/YearInReviewBanner'
import useSkinForegroundColor from '@/hooks/theme/useSkinForegroundColor'
import { useResponsiveLayout } from '@/hooks/ui/useResponsiveLayout'
import { markPerfInteractive } from '@/lib/performance'

const renderScene = SceneMap({
	local: LocalPlaylistListComponent,
	favorite: FavoriteFolderListComponent,
	collection: CollectionListComponent,
	multiPage: MultiPageVideosListComponent,
})

const routes = [
	{ key: 'local', title: '播放列表', testID: 'library-tab-local' },
	{ key: 'favorite', title: '收藏夹' },
	{ key: 'collection', title: '合集' },
	{ key: 'multiPage', title: '分 p' },
]

export enum Tabs {
	Local = 0,
	Favorite = 1,
	Collection = 2,
	MultiPage = 3,
}

function LibraryContent() {
	const [index, setIndex] = useState(Tabs.Local)
	const [_, startTransition] = useTransition()
	const insets = useSafeAreaInsets()
	const { width, fontScale } = useResponsiveLayout()
	const tabWidth = Math.max(width / routes.length, 80 * fontScale)
	const colors = useTheme().colors
	const headerForegroundColor = useSkinForegroundColor()
	const { tab } = useLocalSearchParams<{ tab: string }>()

	useEffect(() => {
		void markPerfInteractive()
	}, [])

	// 仅在路由参数变化时定位分页，返回音乐库时保留用户当前选择。
	useEffect(() => {
		if (tab === undefined) return
		const numTab = Number(tab)

		if (!Number.isInteger(numTab) || numTab < 0 || numTab >= routes.length)
			return
		startTransition(() => {
			setIndex(numTab)
		})
	}, [tab, startTransition])

	return (
		<View style={[styles.container, { backgroundColor: colors.background }]}>
			<SkinAppbarBackground height={insets.top + 100} />
			<View
				style={{
					paddingBottom: 0,
					flex: 1,
					paddingTop: insets.top + 8,
				}}
			>
				<View style={[styles.header]}>
					<Text
						variant='headlineSmall'
						style={[styles.title, { color: headerForegroundColor }]}
					>
						音乐库
					</Text>
				</View>
				<View style={styles.banner}>
					<YearInReviewBanner screen='library' />
				</View>
				<TabView
					style={[styles.tabView, { backgroundColor: 'transparent' }]}
					navigationState={{ index, routes }}
					renderScene={renderScene}
					// 只渲染当前子页，其余子页首次切换过去时才渲染，避免首屏同时挂载 4 个列表
					lazy
					renderTabBar={(props) => (
						<TabBar
							scrollEnabled={tabWidth * routes.length > width}
							tabStyle={{ width: tabWidth, paddingHorizontal: 4 }}
							style={{
								backgroundColor: 'transparent',
								marginBottom: 8,
								marginTop: 8,
							}}
							indicatorStyle={{ backgroundColor: colors.onSecondaryContainer }}
							activeColor={colors.onSecondaryContainer}
							inactiveColor={colors.onSurface}
							{...props}
						/>
					)}
					onIndexChange={(i) => {
						startTransition(() => {
							setIndex(i)
						})
					}}
					commonOptions={{
						label: ({ labelText, color, style }) => (
							<Text
								numberOfLines={1}
								style={[style, { color }]}
							>
								{labelText}
							</Text>
						),
					}}
					options={{
						favorite: {
							icon: ({ focused, color, size }) => (
								<Icon
									name={
										focused ? 'star-box-multiple' : 'star-box-multiple-outline'
									}
									size={size}
									color={color}
								/>
							),
						},
						collection: {
							icon: ({ focused, color, size }) => (
								<Icon
									name={focused ? 'folder' : 'folder-outline'}
									size={size}
									color={color}
								/>
							),
						},
						multiPage: {
							icon: ({ focused, color, size }) => (
								<Icon
									name={focused ? 'folder-play' : 'folder-play-outline'}
									size={size}
									color={color}
								/>
							),
						},
						local: {
							icon: ({ focused, color, size }) => (
								<Icon
									name={focused ? 'list-box' : 'list-box-outline'}
									size={size}
									color={color}
								/>
							),
						},
					}}
				/>
			</View>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	banner: {
		marginHorizontal: 16,
	},
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		minHeight: 56,
		marginHorizontal: 16,
		justifyContent: 'space-between',
	},
	title: {
		fontWeight: 'bold',
	},
	tabView: {
		flex: 1,
	},
})

export default function Library() {
	const focused = useIsFocused()

	return (
		<SharedTransitionBoundary isActive={focused}>
			<LibraryScreen />
		</SharedTransitionBoundary>
	)
}

function LibraryScreen() {
	return (
		<NativeTabPage name='(tabs)/library/[tab]'>
			<LibraryContent />
		</NativeTabPage>
	)
}
