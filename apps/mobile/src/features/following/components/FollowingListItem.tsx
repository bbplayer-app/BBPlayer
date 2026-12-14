import { useRouter } from 'expo-router'
import { StyleSheet, View } from 'react-native'
import { List } from 'react-native-paper'

import {
	PlaylistCover,
	PlaylistTitle,
	prepareCover,
} from '@/features/playlist/PlaylistCover'
import type { BilibiliFollowingProfile } from '@/types/apis/bilibili'

export function FollowingListItem({
	user,
}: {
	user: BilibiliFollowingProfile
}) {
	const router = useRouter()
	const tag = `following-${user.mid}`

	return (
		<List.Item
			testID='following-user'
			title={() => (
				<PlaylistTitle
					tag={tag}
					variant='bodyLarge'
					numberOfLines={1}
				>
					{user.uname}
				</PlaylistTitle>
			)}
			titleNumberOfLines={1}
			description={user.sign || '查看投稿'}
			descriptionNumberOfLines={1}
			style={styles.row}
			left={() => (
				<View style={styles.avatar}>
					<PlaylistCover
						tag={tag}
						id={user.mid}
						title={user.uname}
						cover={user.face}
						size={48}
						borderRadius={60}
					/>
				</View>
			)}
			right={(props) => (
				<List.Icon
					{...props}
					icon='chevron-right'
				/>
			)}
			onPress={() =>
				router.navigate({
					pathname: '/playlist/remote/uploader/[mid]',
					params: {
						mid: user.mid.toString(),
						...prepareCover(tag, {
							id: user.mid,
							title: user.uname,
							cover: user.face,
						}),
					},
				})
			}
		/>
	)
}

const styles = StyleSheet.create({
	row: { height: 72 },
	avatar: {
		width: 48,
		height: 48,
		borderRadius: 24,
		marginLeft: 16,
		alignSelf: 'center',
	},
})
