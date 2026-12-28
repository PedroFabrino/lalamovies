import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';

export const watchRequests = sqliteTable('watch_requests', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  mediaType: text('media_type', { enum: ['movie', 'tv_show', 'anime'] }).notNull(),
  metadataId: text('metadata_id').notNull(),
  metadataSource: text('metadata_source', { enum: ['tmdb', 'anilist'] }).notNull(),
  title: text('title').notNull(),
  year: integer('year'),
  seasonNumber: integer('season_number'),
  targetEpisode: integer('target_episode'),
  triggeredCount: integer('triggered_count').notNull().default(0),
  failureCount: integer('failure_count').notNull().default(0),
  status: text('status', {
    enum: [
      'pending_release',
      'checking',
      'notified',
      'triggered',
      'completed',
      'rejected',
      'cancelled',
      'error',
    ],
  }).notNull().default('checking'),
  tmdbReleaseDate: text('tmdb_release_date'),
  prowlarrReleaseTitle: text('prowlarr_release_title'),
  prowlarrReleaseMagnet: text('prowlarr_release_magnet'),
  prowlarrReleaseScore: integer('prowlarr_release_score'),
  discordMessageId: text('discord_message_id'),
  notifyAt: text('notify_at'),
  posterUrl: text('poster_url'),
  requesterUsername: text('requester_username'),
  requesterEmail: text('requester_email'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  cancelledAt: text('cancelled_at'),
  cancelledBy: text('cancelled_by'),
  graceOverrideHours: integer('grace_override_hours'),
  lastCheckResult: text('last_check_result'),
  smart: integer('smart', { mode: 'boolean' }).notNull().default(false),
  smartStartEpisode: integer('smart_start_episode'),
  smartSince: text('smart_since'),
  smartWaiting: integer('smart_waiting', { mode: 'boolean' }).notNull().default(false),
});

export type WatchRequest = typeof watchRequests.$inferSelect;
export type NewWatchRequest = typeof watchRequests.$inferInsert;

export const waitlistCoRequesters = sqliteTable(
  'waitlist_co_requesters',
  {
    waitlistId: text('waitlist_id')
      .notNull()
      .references(() => watchRequests.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    addedAt: text('added_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.waitlistId, table.userId] }),
  ]
);

export type WaitlistCoRequester = typeof waitlistCoRequesters.$inferSelect;
export type NewWaitlistCoRequester = typeof waitlistCoRequesters.$inferInsert;