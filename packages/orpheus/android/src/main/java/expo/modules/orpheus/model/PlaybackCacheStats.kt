package expo.modules.orpheus.model

import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.types.OptimizedRecord

@OptimizedRecord
class PlaybackCacheStats : Record {
    @Field
    var cacheSizeBytes: Long = 0

    @Field
    var maxSizeBytes: Long = 0

    @Field
    var entryCount: Int = 0

    /** 当前这轮累计统计的起始时间（epoch ms）。 */
    @Field
    var startedAtEpochMs: Long = 0

    @Field
    var hitBytes: Long = 0

    @Field
    var hitCount: Long = 0

    @Field
    var networkBytes: Long = 0

    @Field
    var cacheIgnoredCount: Long = 0

    @Field
    var evictedBytes: Long = 0

    @Field
    var evictionCount: Long = 0
}
