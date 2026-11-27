CREATE TABLE `device_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`passkey_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`name` text NOT NULL,
	`public_key` text NOT NULL,
	`vouch` text NOT NULL,
	`root_copy` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`passkey_id`) REFERENCES `passkey`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `device_keys_user` ON `device_keys` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_keys_passkey` ON `device_keys` (`passkey_id`);--> statement-breakpoint
CREATE TABLE `root_keys` (
	`user_id` text PRIMARY KEY NOT NULL,
	`vouch_public_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
