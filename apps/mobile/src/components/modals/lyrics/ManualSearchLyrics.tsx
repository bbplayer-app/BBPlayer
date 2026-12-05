import { LegendList } from '@legendapp/list/react-native'
import { memo, useCallback, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Dialog, Text, TouchableRipple } from 'react-native-paper'
import { Searchbar as SearchBar } from 'react-native-paper'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import Button from '@/components/common/Button'
import { useFetchLyrics } from '@/hooks/mutations/lyrics'
import { useManualSearchLyrics } from '@/hooks/queries/lyrics'
import { useModalStore } from '@/hooks/stores/useModalStore'
import type { ListRenderItemInfoWithExtraData } from '@/types/legendlist'
import type { LyricSearchResult } from '@/types/player/lyrics'
import { formatDurationToHHMMSS } from '@/utils/time'

const SOURCE_MAP = {
	netease: '网易云',
	qqmusic: 'QQ 音乐',
	kuwo: '酷我',
	kugou: '酷狗',
	baidu: '百度',
}

const PROVIDER_COUNT = 3

const renderItem = ({
	item,
	extraData,
}: ListRenderItemInfoWithExtraData<
	LyricSearchResult[0],
	{
		isFetchingLyrics: boolean
		handlePressItem: (item: LyricSearchResult[0]) => void
		pendingItemKey: string | null
	}
>) => {
	if (!extraData) throw new Error('Extradata 不存在')

	return (
		<SearchItem
			item={item}
			onPress={extraData.handlePressItem}
			disabled={extraData.isFetchingLyrics}
			loading={extraData.pendingItemKey === `${item.source}:${item.remoteId}`}
		/>
	)
}

const SearchItem = memo(function SearchItem({
	item,
	onPress,
	disabled,
	loading,
}: {
	item: LyricSearchResult[0]
	onPress: (item: LyricSearchResult[0]) => void
	disabled: boolean
	loading: boolean
}) {
	return (
		<TouchableRipple
			testID='lyrics-search-result'
			style={styles.searchItem}
			onPress={() => onPress(item)}
			disabled={disabled}
		>
			<View style={styles.searchItemContent}>
				<View style={styles.searchItemText}>
					<Text variant='bodyMedium'>{item.title}</Text>
					<Text variant='bodySmall'>{`${item.artist} - ${formatDurationToHHMMSS(
						Math.round(item.duration),
					)} - ${SOURCE_MAP[item.source]}`}</Text>
				</View>
				{loading && <ActivityIndicator size='small' />}
			</View>
		</TouchableRipple>
	)
})

const ManualSearchLyricsModal = ({
	uniqueKey,
	initialQuery,
}: {
	uniqueKey: string
	initialQuery: string
}) => {
	const [query, setQuery] = useState(initialQuery)
	const close = useModalStore((state) => state.close)

	const {
		results: searchResult,
		search: searchIt,
		retryFailed,
		isSearching,
		hasSearched,
		isSettled,
		submittedQuery,
		failedProviders,
	} = useManualSearchLyrics(uniqueKey, initialQuery)

	const {
		mutate: fetchLyrics,
		isPending: isFetchingLyrics,
		variables: fetchingVariables,
	} = useFetchLyrics()

	const pendingItemKey =
		isFetchingLyrics && fetchingVariables
			? `${fetchingVariables.item.source}:${fetchingVariables.item.remoteId}`
			: null

	const handlePressItem = useCallback(
		(item: LyricSearchResult[0]) => {
			fetchLyrics(
				{
					uniqueKey,
					item,
				},
				{ onSuccess: () => close('ManualSearchLyrics') },
			)
		},
		[close, fetchLyrics, uniqueKey],
	)

	const extraData = useMemo(
		() => ({ isFetchingLyrics, handlePressItem, pendingItemKey }),
		[handlePressItem, isFetchingLyrics, pendingItemKey],
	)

	const keyExtractor = useCallback(
		(item: LyricSearchResult[0]) => `${item.source}:${item.remoteId}`,
		[],
	)

	const failedLabels = failedProviders
		.map((provider) => SOURCE_MAP[provider])
		.join('、')

	const allProvidersFailed = failedProviders.length === PROVIDER_COUNT
	const hasPartialFailure = failedProviders.length > 0 && !allProvidersFailed

	const failureText = allProvidersFailed
		? '全部来源搜索失败'
		: `${failedLabels} 搜索失败`

	const renderContent = () => {
		if (searchResult.length > 0) {
			return (
				<LegendList
					// 换关键词时重建列表，避免新结果插在顶部后滚动位置错乱
					key={submittedQuery}
					data={searchResult}
					renderItem={renderItem}
					keyExtractor={keyExtractor}
					extraData={extraData}
					recycleItems
				/>
			)
		}

		// 预填的关键词会在打开时自动搜索；只有关键词为空时才会走到这里
		if (!hasSearched) {
			return (
				<View style={styles.centerContainer}>
					<Text style={styles.centerText}>输入歌曲名后回车搜索</Text>
				</View>
			)
		}

		// 搜索还没全部返回（含自动搜索发出请求前的首帧、重试中），不要抢先报「没找到」
		if (!isSettled) {
			return (
				<View style={styles.centerContainer}>
					<ActivityIndicator size={'large'} />
				</View>
			)
		}

		if (allProvidersFailed) {
			return (
				<View style={styles.centerContainer}>
					<Text style={styles.centerText}>歌词搜索失败，请检查网络后重试</Text>
					<Button
						mode='text'
						onPress={retryFailed}
					>
						重试
					</Button>
				</View>
			)
		}

		return (
			<View style={styles.centerContainer}>
				<Text style={styles.centerText}>没有找到匹配的歌词</Text>
				{hasPartialFailure && (
					<Text
						variant='bodySmall'
						style={styles.partialFailureText}
					>
						{failedLabels} 搜索失败
					</Text>
				)}
				{hasPartialFailure && (
					<Button
						mode='text'
						onPress={retryFailed}
					>
						重试
					</Button>
				)}
			</View>
		)
	}

	return (
		<>
			<Dialog.Title style={styles.dialogTitle}>
				<View style={styles.titleContainer}>
					<Text variant='headlineSmall'>手动搜索歌词</Text>
					{isSearching && (
						<ActivityIndicator
							size='small'
							style={styles.loadingIndicator}
						/>
					)}
				</View>
			</Dialog.Title>
			<Dialog.Content>
				<SearchBar
					value={query}
					onChangeText={setQuery}
					placeholder='输入歌曲名'
					onSubmitEditing={() => searchIt(query)}
				/>
			</Dialog.Content>
			{searchResult.length > 0 && failedProviders.length > 0 && (
				<View style={styles.failureBanner}>
					<Text
						variant='bodySmall'
						style={styles.failureBannerText}
					>
						{failureText}
					</Text>
					<Button
						mode='text'
						compact
						onPress={retryFailed}
						disabled={isSearching}
						loading={isSearching}
					>
						重试
					</Button>
				</View>
			)}
			<Dialog.ScrollArea style={styles.scrollArea}>
				{renderContent()}
			</Dialog.ScrollArea>
			<Dialog.Actions>
				<Button onPress={() => close('ManualSearchLyrics')}>取消</Button>
			</Dialog.Actions>
		</>
	)
}

const styles = StyleSheet.create({
	searchItem: {
		paddingVertical: 8,
	},
	searchItemContent: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
	},
	searchItemText: {
		flex: 1,
	},
	centerContainer: {
		flex: 1,
		justifyContent: 'center',
		alignItems: 'center',
	},
	centerText: {
		textAlign: 'center',
	},
	partialFailureText: {
		marginTop: 4,
		textAlign: 'center',
		opacity: 0.7,
	},
	failureBanner: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		paddingHorizontal: 24,
		paddingBottom: 8,
		gap: 8,
	},
	failureBannerText: {
		flex: 1,
		opacity: 0.7,
	},
	scrollArea: {
		height: 300,
	},
	dialogTitle: {
		alignItems: 'center',
	},
	titleContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
	},
	loadingIndicator: {
		marginLeft: 8,
	},
})

export default ManualSearchLyricsModal
