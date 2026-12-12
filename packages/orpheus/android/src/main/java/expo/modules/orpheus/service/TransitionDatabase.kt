package expo.modules.orpheus.service

import androidx.room.ColumnInfo
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase

/**
 * 过渡历史的表结构（Room），和 [AnalysisDatabase] 分开：
 * 清分析缓存不会顺手把调试记录删掉，表结构也不会互相牵连。
 *
 * `payload` 是整条记录的原样 JSON，统计需要的几个字段单独提出来建索引；
 * 查询按 `at` 倒序分页，不再一次读整个文件。
 */
@Entity(
    tableName = "transition",
    indices = [Index(value = ["at"], name = "transition_at")],
)
class TransitionRow(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "at") val at: Long,
    @ColumnInfo(name = "outcome") val outcome: String,
    @ColumnInfo(name = "payload") val payload: String,
)

data class TransitionOutcomeCount(
    @ColumnInfo(name = "outcome") val outcome: String,
    @ColumnInfo(name = "n") val n: Int,
)

@Dao
interface TransitionDao {
    @Insert
    fun insert(row: TransitionRow): Long

    @Query("SELECT payload FROM transition ORDER BY at DESC, id DESC LIMIT :limit OFFSET :offset")
    fun page(limit: Int, offset: Int): List<String>

    @Query("SELECT payload FROM transition ORDER BY at DESC, id DESC LIMIT 1")
    fun last(): String?

    @Query("SELECT COUNT(*) FROM transition")
    fun count(): Int

    @Query("SELECT outcome, COUNT(*) AS n FROM transition GROUP BY outcome")
    fun outcomeCounts(): List<TransitionOutcomeCount>

    @Query("DELETE FROM transition")
    fun clear()

    @Query(
        "DELETE FROM transition WHERE id NOT IN " +
            "(SELECT id FROM transition ORDER BY at DESC, id DESC LIMIT :keep)",
    )
    fun trim(keep: Int)
}

@Database(entities = [TransitionRow::class], version = 1, exportSchema = false)
abstract class TransitionDatabase : RoomDatabase() {
    abstract fun dao(): TransitionDao
}
