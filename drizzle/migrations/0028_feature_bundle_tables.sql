CREATE TABLE `calendar_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`room_key` text NOT NULL,
	`platform` text NOT NULL,
	`title` text NOT NULL,
	`notes` text,
	`due_at` integer,
	`done_at` integer,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `calendar_items_room_key_due_idx` ON `calendar_items` (`room_key`,`due_at`,`done_at`);--> statement-breakpoint
CREATE TABLE `webhook_templates` (
	`room_key` text PRIMARY KEY NOT NULL,
	`template` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
