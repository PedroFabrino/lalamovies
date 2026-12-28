CREATE TABLE `smart_watched_episodes` (
	`user_id` text NOT NULL,
	`metadata_id` text NOT NULL,
	`season_number` integer NOT NULL,
	`episode_number` integer NOT NULL,
	`watched_at` text NOT NULL,
	PRIMARY KEY(`user_id`, `metadata_id`, `season_number`, `episode_number`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
UPDATE `download_requests` SET `last_played_at` = NULL WHERE `last_played_at` = '1970-01-01T00:00:00.000Z';
--> statement-breakpoint
UPDATE `request_episodes` SET `last_played_at` = NULL WHERE `last_played_at` = '1970-01-01T00:00:00.000Z';
