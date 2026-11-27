CREATE TABLE `mcp_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`subscription_id` text NOT NULL,
	`body` text NOT NULL,
	`attempts` integer NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`finished_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`subscription_id`) REFERENCES `mcp_subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mcp_deliveries_due` ON `mcp_deliveries` (`finished_at`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `mcp_deliveries_subscription` ON `mcp_deliveries` (`subscription_id`);--> statement-breakpoint
CREATE TABLE `mcp_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`event_name` text NOT NULL,
	`resource_id` text NOT NULL,
	`permission_id` text,
	`callback_url` text NOT NULL,
	`secret` text NOT NULL,
	`verified_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`stopped_at` integer,
	`observed_status` text,
	`checked_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mcp_subscriptions_credential` ON `mcp_subscriptions` (`user_id`,`client_id`);--> statement-breakpoint
CREATE INDEX `mcp_subscriptions_resource` ON `mcp_subscriptions` (`resource_id`);--> statement-breakpoint
CREATE INDEX `mcp_subscriptions_permission` ON `mcp_subscriptions` (`permission_id`);--> statement-breakpoint
CREATE INDEX `mcp_subscriptions_checked` ON `mcp_subscriptions` (`checked_at`);