CREATE TABLE "reserved_usernames" (
	"username" text PRIMARY KEY NOT NULL,
	"reserved_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "username_confirmed" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "public_profile" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "locale" text DEFAULT 'en-GB';--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "timezone" text DEFAULT 'Europe/London';