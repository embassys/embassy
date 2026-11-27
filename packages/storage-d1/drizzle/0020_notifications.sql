CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`about_id` text,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	`cleared_at` integer,
	`email_sent_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_one_shot` ON `notifications` (`user_id`,`kind`,`subject_id`);--> statement-breakpoint
CREATE INDEX `notifications_subject` ON `notifications` (`subject_id`);--> statement-breakpoint
CREATE INDEX `notifications_user_created` ON `notifications` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_created` ON `notifications` (`created_at`);--> statement-breakpoint
CREATE TABLE `push_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`notification_id` text NOT NULL,
	`device_id` text NOT NULL,
	`action` text NOT NULL,
	`attempts` integer NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`finished_at` integer,
	`outcome` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`notification_id`) REFERENCES `notifications`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`device_id`) REFERENCES `push_devices`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "push_deliveries_action" CHECK("push_deliveries"."action" in ('show', 'clear'))
);
--> statement-breakpoint
CREATE INDEX `push_deliveries_due` ON `push_deliveries` (`finished_at`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `push_deliveries_notification` ON `push_deliveries` (`notification_id`);--> statement-breakpoint
CREATE INDEX `push_deliveries_device` ON `push_deliveries` (`device_id`);