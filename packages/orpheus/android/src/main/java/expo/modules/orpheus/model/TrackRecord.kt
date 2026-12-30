package expo.modules.orpheus.model

import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.types.OptimizedRecord
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@OptimizedRecord
@Serializable
class TrackRecord : Record {
    @Field
    @SerialName("id")
    var id: String = ""

    @Field
    @SerialName("sourceKey")
    var sourceKey: String? = null

    @Field
    @SerialName("url")
    var url: String = ""

    @Field
    @SerialName("title")
    var title: String? = null

    @Field
    @SerialName("artist")
    var artist: String? = null

    @Field
    @SerialName("artwork")
    var artwork: String? = null

    // unit: second
    @Field
    @SerialName("duration")
    var duration: Double? = null

    // Absolute source bounds [startMs, endMs). Playback positions are relative to startMs.
    @Field
    @SerialName("startMs")
    var startMs: Long? = null

    @Field
    @SerialName("endMs")
    var endMs: Long? = null
}