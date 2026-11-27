ALTER TABLE "access_log" ADD COLUMN "action" text;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "fields" text[];--> statement-breakpoint
ALTER TABLE "permissions" ADD COLUMN "decision_note" text;--> statement-breakpoint
ALTER TABLE "permissions" ADD COLUMN "revoke_reason" text;