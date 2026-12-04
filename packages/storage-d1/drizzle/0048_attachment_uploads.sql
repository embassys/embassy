CREATE TABLE `attachment_upload_chunks` (
	`upload_id` text NOT NULL,
	`seq` integer NOT NULL,
	`sealed` text NOT NULL,
	PRIMARY KEY(`upload_id`, `seq`),
	FOREIGN KEY (`upload_id`) REFERENCES `attachment_uploads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `attachment_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`client_id` text NOT NULL,
	`filename` text NOT NULL,
	`media_type` text NOT NULL,
	`expected_bytes` integer NOT NULL,
	`size_bytes` integer,
	`sha256` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`action_id` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`action_id`) REFERENCES `template_executions`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "attachment_uploads_status_valid" CHECK("attachment_uploads"."status" in ('pending', 'ready', 'attached'))
);
--> statement-breakpoint
CREATE INDEX `attachment_uploads_owner` ON `attachment_uploads` (`owner_id`,`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `attachment_uploads_action` ON `attachment_uploads` (`action_id`);--> statement-breakpoint
CREATE INDEX `attachment_uploads_expires` ON `attachment_uploads` (`expires_at`);