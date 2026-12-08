package com.knowledgehub.core.database

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Database(
    entities = [
        SpaceEntity::class,
        PageEntity::class,
        PageContentEntity::class,
        PageObjectEntity::class,
        SyncStateEntity::class,
        DraftEntity::class,
        NotificationEntity::class,
        InboxOutboxEntity::class,
    ],
    version = 3,
    exportSchema = false,
)
abstract class KhDatabase : RoomDatabase() {
    abstract fun spaceDao(): SpaceDao
    abstract fun pageDao(): PageDao
    abstract fun pageContentDao(): PageContentDao
    abstract fun pageObjectDao(): PageObjectDao
    abstract fun syncStateDao(): SyncStateDao
    abstract fun draftDao(): DraftDao
    abstract fun notificationDao(): NotificationDao
    abstract fun inboxOutboxDao(): InboxOutboxDao
}

/** v3：随手贴离线暂存表；只建表，保留既有缓存。 */
val MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS `inbox_outbox` (
                `id` TEXT NOT NULL,
                `userId` TEXT NOT NULL,
                `spaceId` TEXT,
                `kind` TEXT NOT NULL,
                `text` TEXT,
                `filePath` TEXT,
                `name` TEXT,
                `mime` TEXT,
                `size` INTEGER,
                `description` TEXT,
                `createdAt` INTEGER NOT NULL,
                `state` TEXT NOT NULL,
                `attempts` INTEGER NOT NULL,
                `lastError` TEXT,
                PRIMARY KEY(`id`)
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS `index_inbox_outbox_userId` ON `inbox_outbox` (`userId`)")
        db.execSQL("CREATE INDEX IF NOT EXISTS `index_inbox_outbox_state` ON `inbox_outbox` (`state`)")
    }
}

@Module
@InstallIn(SingletonComponent::class)
object DatabaseModule {
    @Provides
    @Singleton
    fun database(@ApplicationContext context: Context): KhDatabase =
        Room.databaseBuilder(context, KhDatabase::class.java, "kh-cache.db")
            .addMigrations(MIGRATION_2_3)
            .fallbackToDestructiveMigration()
            .build()

    @Provides fun spaceDao(db: KhDatabase): SpaceDao = db.spaceDao()
    @Provides fun pageDao(db: KhDatabase): PageDao = db.pageDao()
    @Provides fun pageContentDao(db: KhDatabase): PageContentDao = db.pageContentDao()
    @Provides fun pageObjectDao(db: KhDatabase): PageObjectDao = db.pageObjectDao()
    @Provides fun syncStateDao(db: KhDatabase): SyncStateDao = db.syncStateDao()
    @Provides fun draftDao(db: KhDatabase): DraftDao = db.draftDao()
    @Provides fun notificationDao(db: KhDatabase): NotificationDao = db.notificationDao()
    @Provides fun inboxOutboxDao(db: KhDatabase): InboxOutboxDao = db.inboxOutboxDao()
}
