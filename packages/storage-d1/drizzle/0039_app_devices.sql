CREATE TABLE `__new_device_joins` (
	`user_id` text PRIMARY KEY NOT NULL,
	`passkey_id` text,
	`credential_id` text NOT NULL,
	`name` text NOT NULL,
	`public_key` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`passkey_id`) REFERENCES `passkey`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_device_joins`("user_id", "passkey_id", "credential_id", "name", "public_key", "expires_at", "created_at", "updated_at") SELECT "user_id", "passkey_id", "credential_id", "name", "public_key", "expires_at", "created_at", "updated_at" FROM `device_joins`;--> statement-breakpoint
DROP TABLE `device_joins`;--> statement-breakpoint
ALTER TABLE `__new_device_joins` RENAME TO `device_joins`;--> statement-breakpoint
CREATE TABLE `__new_device_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`passkey_id` text,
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
INSERT INTO `__new_device_keys`("id", "user_id", "passkey_id", "credential_id", "name", "public_key", "vouch", "root_copy", "created_at", "updated_at") SELECT "id", "user_id", "passkey_id", "credential_id", "name", "public_key", "vouch", "root_copy", "created_at", "updated_at" FROM `device_keys`;--> statement-breakpoint
DROP TABLE `device_keys`;--> statement-breakpoint
ALTER TABLE `__new_device_keys` RENAME TO `device_keys`;--> statement-breakpoint
CREATE INDEX `device_keys_user` ON `device_keys` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_keys_passkey` ON `device_keys` (`passkey_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_keys_credential` ON `device_keys` (`user_id`,`credential_id`);