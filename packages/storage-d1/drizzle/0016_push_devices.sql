CREATE TABLE `push_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`platform` text NOT NULL,
	`app_id` text NOT NULL,
	`environment` text NOT NULL,
	`token` text NOT NULL,
	`public_key` text NOT NULL,
	`auth_secret` text NOT NULL,
	`groups` text NOT NULL,
	`locale` text,
	`session_hash` text NOT NULL,
	`install_id` text,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "push_devices_platform" CHECK("push_devices"."platform" in ('apns', 'fcm')),
	CONSTRAINT "push_devices_environment" CHECK("push_devices"."environment" in ('development', 'production'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_devices_token` ON `push_devices` (`platform`,`token`);--> statement-breakpoint
CREATE INDEX `push_devices_user` ON `push_devices` (`user_id`);--> statement-breakpoint
CREATE INDEX `push_devices_session` ON `push_devices` (`session_hash`);