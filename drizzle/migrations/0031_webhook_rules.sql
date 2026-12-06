CREATE TABLE `webhook_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`room_key` text NOT NULL,
	`source` text NOT NULL,
	`event_filter` text,
	`instruction` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `webhook_rules_room_source_idx` ON `webhook_rules` (`room_key`,`source`,`enabled`);