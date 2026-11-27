CREATE TABLE `actions` (
	`id` text PRIMARY KEY NOT NULL,
	`permission_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`holder_id` text NOT NULL,
	`capability` text NOT NULL,
	`key` text NOT NULL,
	`sealed` text,
	`status` text DEFAULT 'pending_review' NOT NULL,
	`receipt` text,
	`error` text,
	`requested_by` text,
	`created_at` integer NOT NULL,
	`review_expires_at` integer NOT NULL,
	`decided_at` integer,
	FOREIGN KEY (`permission_id`) REFERENCES `permissions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`holder_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `actions_permission` ON `actions` (`permission_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `actions_owner` ON `actions` (`owner_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `actions_one_live` ON `actions` (`permission_id`,`key`) WHERE status in ('pending_review', 'running', 'succeeded');