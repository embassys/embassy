CREATE TABLE `reserved_usernames` (
	`username` text PRIMARY KEY NOT NULL,
	`reserved_until` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `user` ADD `username_confirmed` integer DEFAULT false;--> statement-breakpoint
ALTER TABLE `user` ADD `public_profile` integer DEFAULT false;--> statement-breakpoint
ALTER TABLE `user` ADD `locale` text DEFAULT 'en-GB';--> statement-breakpoint
ALTER TABLE `user` ADD `timezone` text DEFAULT 'Europe/London';