UPDATE tracks AS segment
SET playback_range = json_insert(
    segment.playback_range,
    '$.sourceCoverUrl',
    (SELECT source.cover_url FROM tracks AS source
     WHERE source.unique_key = json_extract(segment.playback_range, '$.sourceKey'))
)
WHERE segment.unique_key GLOB 'segment::*'
  AND json_valid(segment.playback_range)
  AND json_extract(segment.playback_range, '$.segmentId') IS NOT NULL;
