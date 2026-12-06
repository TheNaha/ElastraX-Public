CREATE TABLE `token_usage` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`room_key` text NOT NULL,
	`platform` text NOT NULL,
	`model` text NOT NULL,
	`prompt_tokens` integer NOT NULL,
	`completion_tokens` integer NOT NULL,
	`total_tokens` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `token_usage_room_key_created_at_idx` ON `token_usage` (`room_key`,`created_at`);--> statement-breakpoint
ALTER TABLE `calendar_items` ADD `notified_at` integer;--> statement-breakpoint
CREATE INDEX `calendar_items_pending_due_idx` ON `calendar_items` (`due_at`,`done_at`,`notified_at`);