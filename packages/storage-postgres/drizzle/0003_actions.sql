CREATE TABLE "actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"permission_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"holder_id" text NOT NULL,
	"capability" text NOT NULL,
	"key" text NOT NULL,
	"sealed" text,
	"status" text DEFAULT 'pending_review' NOT NULL,
	"receipt" jsonb,
	"error" text,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"review_expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_holder_id_user_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "actions_permission" ON "actions" USING btree ("permission_id","created_at");--> statement-breakpoint
CREATE INDEX "actions_owner" ON "actions" USING btree ("owner_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "actions_one_live" ON "actions" USING btree ("permission_id","key") WHERE status in ('pending_review', 'running', 'succeeded');