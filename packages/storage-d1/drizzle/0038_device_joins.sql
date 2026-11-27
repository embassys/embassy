CREATE TABLE `device_joins` (
	`user_id` text PRIMARY KEY NOT NULL,
	`passkey_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`name` text NOT NULL,
	`public_key` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`passkey_id`) REFERENCES `passkey`(`id`) ON UPDATE no action ON DELETE cascade
);
