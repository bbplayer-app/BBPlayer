import { useFocusEffect, useRouter } from 'expo-router'
import {
	type ComponentRef,
	useCallback,
	useDeferredValue,
	useEffect,
	useRef,
	useState,
} from 'react'
import {
	BackHandler,
	Keyboard,
	KeyboardAvoidingView,
	Platform,
	Pressable,
	StyleSheet,
	ToastAndroid,
	View,
} from 'react-native'
import { useMMKVObject } from 'react-native-mmkv'
import { Searchbar, Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import { alert } from '@/components/modals/AlertModal'
import NativeTabPage from '@/components/NativeTabPage'
import SkinAppbarBackground from '@/components/navigation/SkinAppbarBackground'
import SearchHistory, {
	type SearchHistoryItem,
} from '@/features/search/SearchHistory'
import SearchSuggestions from '@/features/search/SearchSuggestions'
import { YearInReviewBanner } from '@/features/yearInReview/YearInReviewBanner'
import useCurrentTrack from '@/hooks/player/useCurrentTrack'
import useSkinForegroundColor from '@/hooks/theme/useSkinForegroundColor'
import { MAX_WIDTH } from '@/hooks/ui/useResponsiveLayout'
import { useAppIncomingShare } from '@/hooks/useAppIncomingShare'
import { markPerfInteractive } from '@/lib/performance'
import { toastAndLogError } from '@/utils/error-handling'
import {
	matchSearchStrategies,
	navigateWithSearchStrategy,
} from '@/utils/search'

const SEARCH_HISTORY_KEY = 'bilibili_search_history'
const MAX_SEARCH_HISTORY = 10

function SearchPageContent() {
	const { colors } = useTheme()
	const insets = useSafeAreaInsets()
	const router = useRouter()
	const haveTrack = useCurrentTrack()
	const headerForegroundColor = useSkinForegroundColor()
	const [searchQuery, setSearchQuery] = useState('')
	const deferredSearchQuery = useDeferredValue(searchQuery)

	const [searchHistory, setSearchHistory] =
		useMMKVObject<SearchHistoryItem[]>(SEARCH_HISTORY_KEY)

	const [isLoading, setIsLoading] = useState(false)
	const [searchFocused, setSearchFocused] = useState(false)

	const suggestionsVisible =
		searchFocused &&
		searchQuery.trim().length > 0 &&
		deferredSearchQuery.trim().length > 0

	const searchBarRef = useRef<ComponentRef<typeof Searchbar>>(null)

	const dismissPanel = useCallback(() => {
		setSearchFocused(false)
		searchBarRef.current?.blur()
		Keyboard.dismiss()
	}, [])

	useFocusEffect(
		useCallback(() => {
			const backSubscription = BackHandler.addEventListener(
				'hardwareBackPress',
				() => {
					if (!searchFocused) return false
					dismissPanel()

					return true
				},
			)

			// Android 在输入法打开时会先由系统处理返回键，此时仍需收起面板。
			const keyboardSubscription = Keyboard.addListener(
				'keyboardDidHide',
				dismissPanel,
			)

			return () => {
				backSubscription.remove()
				keyboardSubscription.remove()
			}
		}, [dismissPanel, searchFocused]),
	)
	useFocusEffect(useCallback(() => () => dismissPanel(), [dismissPanel]))
	const [contentHeight, setContentHeight] = useState(0)
	const contentBottomPadding = haveTrack ? 86 : 24

	const { resolvedSharedPayloads, isResolving, clearSharedPayloads } =
		useAppIncomingShare()

	useEffect(() => {
		void markPerfInteractive()
	}, [])

	const saveSearchHistory = useCallback(
		(history: SearchHistoryItem[]) => {
			try {
				setSearchHistory(history)
			} catch (error) {
				toastAndLogError('保存搜索历史失败', error, 'UI.Search')
			}
		},
		[setSearchHistory],
	)

	const addSearchHistory = useCallback(
		(query: string) => {
			if (!query.trim()) return

			const newItem: SearchHistoryItem = {
				id: `history_${Date.now()}`,
				text: query,
				timestamp: Date.now(),
			}

			const currentHistory = searchHistory ?? []

			const existingIndex = currentHistory.findIndex(
				(item) => item.text.toLowerCase() === query.toLowerCase(),
			)

			let newHistory: SearchHistoryItem[]

			if (existingIndex !== -1) {
				newHistory = [
					newItem,
					...currentHistory.filter(
						(item) => item.text.toLowerCase() !== query.toLowerCase(),
					),
				]
			} else {
				newHistory = [newItem, ...currentHistory]
			}

			if (newHistory.length > MAX_SEARCH_HISTORY) {
				newHistory = newHistory.slice(0, MAX_SEARCH_HISTORY)
			}

			saveSearchHistory(newHistory)
		},
		[searchHistory, saveSearchHistory],
	)

	const handleEnter = useCallback(
		async (query: string) => {
			if (!query.trim()) return
			dismissPanel()
			setIsLoading(true)

			try {
				const result = await matchSearchStrategies(query)

				if (navigateWithSearchStrategy(result, router) === 1) {
					addSearchHistory(query)
				}

				setSearchQuery('')
			} catch (error) {
				toastAndLogError('搜索失败，请重试', error, 'UI.Search')
			}

			setIsLoading(false)
		},
		[addSearchHistory, dismissPanel, router],
	)

	const handleSuggestionPress = useCallback(
		(query: string) => {
			void handleEnter(query)
		},
		[handleEnter],
	)

	const handleClearHistory = useCallback(() => {
		alert(
			'清空搜索历史？',
			'确定要清空吗？',
			[
				{ text: '取消' },
				{
					text: '确定',
					onPress: () => {
						setSearchHistory([])
					},
				},
			],
			{ cancelable: true },
		)
	}, [setSearchHistory])

	const handleRemoveHistoryItem = useCallback(
		(id: string) => {
			const item = searchHistory?.find((h) => h.id === id)

			if (!item) return
			alert(
				'删除搜索历史？',
				`确定要删除「${item.text}」吗？`,
				[
					{ text: '取消' },
					{
						text: '确定',
						onPress: () => {
							const newHistory = searchHistory?.filter((h) => h.id !== id)
							setSearchHistory(newHistory)
						},
					},
				],
				{ cancelable: true },
			)
		},
		[searchHistory, setSearchHistory],
	)

	useEffect(() => {
		if (resolvedSharedPayloads.length === 0) return

		if (resolvedSharedPayloads.length > 1) {
			if (Platform.OS === 'android') {
				ToastAndroid.show('收到多个共享内容，已忽略', ToastAndroid.SHORT)
			} else {
				alert(
					'收到多个共享内容，已忽略',
					'当前版本仅支持处理单个共享内容，已忽略其他内容',
					[{ text: '确定' }],
				)
			}
		}

		const data = resolvedSharedPayloads[0]
		let query: string | undefined

		if (data.shareType === 'text') {
			query = data.value
		}

		if (!query) {
			clearSharedPayloads()

			return
		}

		clearSharedPayloads()
		void handleEnter(query)
	}, [resolvedSharedPayloads, clearSharedPayloads, handleEnter])

	return (
		<KeyboardAvoidingView
			style={[styles.container, { backgroundColor: colors.background }]}
			behavior={Platform.OS === 'ios' ? 'padding' : undefined}
		>
			<SkinAppbarBackground height={insets.top + 100} />
			{searchFocused && (
				<Pressable
					style={StyleSheet.absoluteFill}
					onPress={dismissPanel}
					accessibilityLabel='收起搜索建议'
					testID='search-panel-backdrop'
					// 只用来点空白处收起；遥控器用返回键收起，焦点不能落在这层上。
					focusable={false}
				/>
			)}
			<View
				pointerEvents='none'
				style={[
					styles.header,
					// 标题行固定 56dp，与其他 Tab 页标题位置一致。
					{ paddingTop: insets.top + 8, minHeight: insets.top + 8 + 56 + 16 },
				]}
			>
				<Text
					variant='headlineSmall'
					style={[styles.title, { color: headerForegroundColor }]}
				>
					搜索
				</Text>
			</View>
			<View
				pointerEvents='box-none'
				style={styles.searchbarContainer}
			>
				<Searchbar
					ref={searchBarRef}
					placeholder='关键词 / b23.tv / 视频链接 / av / BV'
					value={searchQuery}
					onChangeText={setSearchQuery}
					onSubmitEditing={() => void handleEnter(searchQuery)}
					onIconPress={() => void handleEnter(searchQuery)}
					onClearIconPress={() => setSearchQuery('')}
					onFocus={() => setSearchFocused(true)}
					onBlur={() => setSearchFocused(false)}
					loading={isLoading}
					editable={!isLoading}
					returnKeyType='search'
					elevation={0}
					mode='bar'
					style={[styles.searchbar, { backgroundColor: colors.surfaceVariant }]}
					testID='search-bar'
				/>
			</View>
			<View
				pointerEvents='box-none'
				style={[styles.content, { paddingBottom: contentBottomPadding }]}
				onLayout={({ nativeEvent }) =>
					setContentHeight(nativeEvent.layout.height)
				}
			>
				{isResolving ? (
					<ActivityIndicator style={styles.resolving} />
				) : (
					<>
						<YearInReviewBanner screen='home' />
						<SearchHistory
							searchHistory={searchHistory}
							onHistoryPress={handleSuggestionPress}
							onClearHistory={handleClearHistory}
							onRemoveHistoryItem={handleRemoveHistoryItem}
							onDismiss={dismissPanel}
							panelVisible={suggestionsVisible}
						/>
						<View
							pointerEvents='box-none'
							style={styles.suggestions}
						>
							<SearchSuggestions
								query={deferredSearchQuery}
								visible={suggestionsVisible}
								availableHeight={contentHeight - contentBottomPadding}
								onSuggestionPress={handleSuggestionPress}
							/>
						</View>
					</>
				)}
			</View>
		</KeyboardAvoidingView>
	)
}

const styles = StyleSheet.create({
	container: { flex: 1 },
	// 宽屏下标题、搜索框和内容作为一列居中，与搜索结果等单列页面一致。
	header: {
		width: '100%',
		maxWidth: MAX_WIDTH.search,
		alignSelf: 'center',
		paddingHorizontal: 16,
		paddingBottom: 16,
		justifyContent: 'center',
	},
	title: { fontWeight: 'bold' },
	searchbarContainer: {
		width: '100%',
		maxWidth: MAX_WIDTH.search,
		alignSelf: 'center',
		paddingHorizontal: 16,
		paddingBottom: 16,
	},
	searchbar: { borderRadius: 9999 },
	content: {
		flex: 1,
		width: '100%',
		maxWidth: MAX_WIDTH.search,
		alignSelf: 'center',
		paddingHorizontal: 16,
	},
	suggestions: { position: 'absolute', top: 0, left: 16, right: 16, zIndex: 1 },
	resolving: { flex: 1 },
})

export default function SearchPage() {
	return (
		<NativeTabPage name='(tabs)/index'>
			<SearchPageContent />
		</NativeTabPage>
	)
}
