import { type as arkType } from 'arktype'

const sharedKey = arkType('string').narrow(
	(key) => !key.startsWith('segment::'),
)

const playbackRangeSchema = arkType({
	startMs: 'number >= 0',
	endMs: 'number > 0',
	sourceDuration: 'number > 0',
	sourceKey: 'string > 0',
	'segmentId?': 'string > 0',
})

export const trackInputSchema = arkType({
	unique_key: sharedKey,
	title: 'string',
	'artist_name?': 'string',
	'artist_id?': 'string',
	'cover_url?': 'string',
	'duration?': 'number',
	'playback_range?': playbackRangeSchema.or('null'),
	bilibili_bvid: 'string',
	'bilibili_cid?': 'string',
}).narrow((track) => {
	const range = track.playback_range

	if (!range) return true

	if (range.segmentId) return false

	const source = `bilibili::${track.bilibili_bvid}`

	const sourceMatches =
		range.sourceKey === source ||
		(!!track.bilibili_cid &&
			range.sourceKey === `${source}::${track.bilibili_cid}`)

	return (
		sourceMatches &&
		track.unique_key === range.sourceKey &&
		Number.isSafeInteger(range.startMs) &&
		Number.isSafeInteger(range.endMs) &&
		range.startMs < range.endMs &&
		range.endMs <= Math.round(range.sourceDuration * 1000)
	)
})

const trackWithSortSchema = arkType({
	track: trackInputSchema,
	sort_key: 'string',
})

const upsertChangeSchema = arkType({
	op: "'upsert'",
	track: trackInputSchema,
	sort_key: 'string',
	operation_at: 'number',
})

const removeChangeSchema = arkType({
	op: "'remove'",
	track_unique_key: sharedKey,
	operation_at: 'number',
})

const reorderChangeSchema = arkType({
	op: "'reorder'",
	track_unique_key: sharedKey,
	sort_key: 'string',
	operation_at: 'number',
})

const changeOperationSchema = upsertChangeSchema
	.or(removeChangeSchema)
	.or(reorderChangeSchema)

export const createPlaylistRequestSchema = arkType({
	title: 'string',
	'description?': 'string',
	'cover_url?': 'string',
	'tracks?': trackWithSortSchema.array(),
})

export const updatePlaylistRequestSchema = arkType({
	'title?': 'string',
	'description?': 'string',
	'cover_url?': 'string',
})

export const playlistChangesRequestSchema = arkType({
	changes: changeOperationSchema.array(),
})

export const getPlaylistChangesRequestSchema = arkType({
	since: 'string.integer.parse',
})

export const subscribePlaylistRequestSchema = arkType({
	'invite_code?': 'string',
})
