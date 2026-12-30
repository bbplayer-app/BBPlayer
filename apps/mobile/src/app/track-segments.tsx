import { useLocalSearchParams } from 'expo-router'
import { View } from 'react-native'
import { ActivityIndicator, Button, Text } from 'react-native-paper'

import SegmentEditor, { EditorHeader } from '@/features/segments/SegmentEditor'
import { trackKeys } from '@/hooks/queries/db/track'
import { useTracedQuery } from '@/hooks/utils/useTracedQuery'
import { trackService } from '@/lib/services/trackService'
import { returnOrThrowAsync } from '@/utils/neverthrow-utils'

export default function TrackSegmentsScreen() {
	const { trackId } = useLocalSearchParams<{ trackId: string }>()
	const id = Number(trackId)
	const valid = Number.isSafeInteger(id) && id > 0

	const query = useTracedQuery({
		span: { name: 'track.segments' },
		queryKey: [...trackKeys.all, 'segmentEditor', id],
		queryFn: ({ span }) =>
			returnOrThrowAsync(trackService.withTrace(span).getTrackById(id)),
		enabled: valid,
		gcTime: 0,
	})

	const track = query.data

	const durationMs = Math.round(
		(track?.playbackRange?.sourceDuration ?? track?.duration ?? 0) * 1000,
	)

	if (track && Number.isSafeInteger(durationMs) && durationMs > 0)
		return (
			<SegmentEditor
				key={id}
				track={track}
				durationMs={durationMs}
			/>
		)

	return (
		<View style={{ flex: 1 }}>
			<EditorHeader />
			{valid && query.isPending ? (
				<ActivityIndicator />
			) : (
				<View style={{ alignItems: 'center', padding: 24 }}>
					<Text>{track ? '无法获取原曲时长' : '无法读取曲目'}</Text>
					{valid && <Button onPress={() => void query.refetch()}>重试</Button>}
				</View>
			)}
		</View>
	)
}
