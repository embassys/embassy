ALTER TABLE "connections" ADD COLUMN "refresh_holder" text;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "refresh_until" timestamp with time zone;