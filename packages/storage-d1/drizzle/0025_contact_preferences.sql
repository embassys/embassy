CREATE TABLE `contact_preferences` (
	`address_hash` text PRIMARY KEY NOT NULL,
	`blocked_all` integer DEFAULT false NOT NULL,
	`blocked_askers` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
