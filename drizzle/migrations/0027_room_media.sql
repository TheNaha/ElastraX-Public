CREATE TABLE `room_media` (
	`id` text PRIMARY KEY NOT NULL,
	`room_key` text NOT NULL,
	`direction` text NOT NULL,
	`mime_type` text NOT NULL,
	`path` text NOT NULL,
	`size` integer NOT NULL,
	`label` text,
	`sender_id` text NOT NULL,
	`provider_message_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `room_media_room_key_created_at_idx` ON `room_media` (`room_key`,`created_at`);--> statement-breakpoint
CREATE INDEX `room_media_expires_at_idx` ON `room_media` (`expires_at`);