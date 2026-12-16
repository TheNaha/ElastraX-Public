DROP INDEX `memories_owner_idx`;--> statement-breakpoint
CREATE INDEX `calendar_items_open_room_due_idx` ON `calendar_items` (`room_key`,`due_at`,`id`) WHERE `done_at` IS NULL;
