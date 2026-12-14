import { LegendList } from '@legendapp/list/react-native'
import { useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import { Divider, Text, useTheme } from 'react-native-paper'
import Animated, { SharedTransition } from 'react-native-reanimated'

import ActivityIndicator from '@/components/common/ActivityIndicator'
import Button from '@/components/common/Button'
import {
	commentQueryKeys,
	useComments,
	useReplyComments,
} from '@/hooks/queries/bilibili/comments'
import { queryClient } from '@/lib/config/queryClient'
import type { BilibiliCommentItem } from '@/types/apis/bilibili'
import type { ListRenderItemInfoWithExtraData } from '@/types/legendlist'

import { CommentItem } from './CommentItem'

interface CommentActions {
	bvid: string
	onReplyPress?: (item: BilibiliCommentItem) => void
}

const commentTransition = SharedTransition.duration(320).fadeContent()

function SharedComment({
	item,
	bvid,
	onReplyPress,
}: CommentActions & { item: BilibiliCommentItem }) {
	return (
		<Animated.View
			sharedTransitionTag={`comment-${bvid}-${item.rpid}`}
			sharedTransitionStyle={commentTransition}
		>
			<CommentItem
				item={item}
				bvid={bvid}
				onReplyPress={onReplyPress}
			/>
		</Animated.View>
	)
}

const renderComment = ({
	item,
	extraData,
}: ListRenderItemInfoWithExtraData<BilibiliCommentItem, CommentActions>) => {
	if (!extraData) throw new Error('Extradata 不存在')

	if (!extraData.onReplyPress)
		return (
			<CommentItem
				item={item}
				bvid={extraData.bvid}
			/>
		)

	return (
		<SharedComment
			item={item}
			bvid={extraData.bvid}
			onReplyPress={extraData.onReplyPress}
		/>
	)
}

const keyExtractor = (item: BilibiliCommentItem) => item.rpid.toString()
const separator = () => <Divider />

function CommentListContent({
	bvid,
	onReplyPress,
	query,
	rootComment,
	replies = false,
}: CommentActions & {
	query: ReturnType<typeof useComments> | ReturnType<typeof useReplyComments>
	rootComment?: BilibiliCommentItem
	replies?: boolean
}) {
	const { colors } = useTheme()

	const {
		data,
		isLoading,
		isError,
		isRefetching,
		refetch,
		hasNextPage,
		fetchNextPage,
		isFetchingNextPage,
	} = query

	const extraData = useMemo(
		() => ({ bvid, onReplyPress }),
		[bvid, onReplyPress],
	)

	const comments = useMemo(
		() => data?.pages.flatMap((page) => page.replies ?? []) ?? [],
		[data],
	)

	if (isLoading && !rootComment)
		return (
			<View style={styles.center}>
				<ActivityIndicator size='large' />
			</View>
		)

	if (isError && !data)
		return (
			<View style={styles.center}>
				<Text>评论加载失败</Text>
				<Button onPress={() => void refetch()}>重试</Button>
			</View>
		)

	return (
		<LegendList
			testID={replies ? 'comment-replies-list' : 'comments-list'}
			style={styles.list}
			data={comments}
			extraData={extraData}
			keyExtractor={keyExtractor}
			renderItem={renderComment}
			recycleItems
			ItemSeparatorComponent={separator}
			ListHeaderComponent={
				rootComment ? (
					<View
						style={{
							borderBottomWidth: StyleSheet.hairlineWidth,
							borderBottomColor: colors.outlineVariant,
						}}
					>
						<SharedComment
							item={rootComment}
							bvid={bvid}
						/>
					</View>
				) : null
			}
			onEndReached={() => {
				if (hasNextPage && !isFetchingNextPage && !query.isFetchNextPageError)
					void fetchNextPage()
			}}
			onEndReachedThreshold={0.5}
			ListFooterComponent={
				isFetchingNextPage ? (
					<ActivityIndicator style={styles.footer} />
				) : query.isFetchNextPageError ? (
					<Button onPress={() => void fetchNextPage()}>重试加载更多</Button>
				) : null
			}
			ListEmptyComponent={
				isLoading ? (
					<ActivityIndicator style={styles.footer} />
				) : (
					<Text style={styles.empty}>{replies ? '暂无回复' : '暂无评论'}</Text>
				)
			}
			refreshing={isRefetching && !isFetchingNextPage}
			onRefresh={() => void refetch()}
			contentContainerStyle={{ paddingBottom: 24 }}
		/>
	)
}

export function CommentsList(props: CommentActions) {
	const query = useComments(props.bvid)

	return (
		<CommentListContent
			{...props}
			query={query}
		/>
	)
}

export function CommentRepliesList({
	bvid,
	rpid,
}: {
	bvid: string
	rpid: number
}) {
	const query = useReplyComments(bvid, rpid)

	const cached = queryClient.getQueryData<
		ReturnType<typeof useComments>['data']
	>(commentQueryKeys.results(bvid, 3))

	const root =
		query.data?.pages[0]?.root ??
		cached?.pages
			.flatMap((page) => page.replies ?? [])
			.find((item) => item.rpid === rpid)

	return (
		<CommentListContent
			bvid={bvid}
			query={query}
			rootComment={root}
			replies
		/>
	)
}

const styles = StyleSheet.create({
	list: { flex: 1 },
	center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
	footer: { padding: 16 },
	empty: { textAlign: 'center', padding: 24 },
})
