CREATE TABLE `permissions` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`holder_id` text NOT NULL,
	`capability` text NOT NULL,
	`terms` text NOT NULL,
	`terms_key` text NOT NULL,
	`purpose` text NOT NULL,
	`requested_by` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`request_expires_at` integer NOT NULL,
	`asked_until` integer,
	`once` integer DEFAULT false NOT NULL,
	`valid_until` integer,
	`connection_ids` text NOT NULL,
	`uses` integer DEFAULT 0 NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	`ended_at` integer,
	`ended_by` text,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`holder_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `permissions_owner` ON `permissions` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `permissions_holder` ON `permissions` (`holder_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `permissions_live` ON `permissions` (`owner_id`,`holder_id`,`capability`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `permissions_one_pending` ON `permissions` (`holder_id`,`owner_id`,`capability`,`terms_key`) WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE `access_log` ADD `requester_id` text REFERENCES user(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `access_log` ADD `permission_id` text REFERENCES permissions(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `access_log_requester_at` ON `access_log` (`requester_id`,`at`);--> statement-breakpoint
ALTER TABLE `user` ADD `username` text;--> statement-breakpoint
CREATE UNIQUE INDEX `user_username_unique` ON `user` (`username`);