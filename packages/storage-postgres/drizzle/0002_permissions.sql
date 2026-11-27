CREATE TABLE "permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"holder_id" text NOT NULL,
	"capability" text NOT NULL,
	"terms" jsonb NOT NULL,
	"terms_key" text NOT NULL,
	"purpose" text NOT NULL,
	"requested_by" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"request_expires_at" timestamp with time zone NOT NULL,
	"asked_until" timestamp with time zone,
	"once" boolean DEFAULT false NOT NULL,
	"valid_until" timestamp with time zone,
	"connection_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"uses" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"ended_by" text
);
--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "requester_id" text;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "permission_id" uuid;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "permissions" ADD CONSTRAINT "permissions_holder_id_user_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "permissions_owner" ON "permissions" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "permissions_holder" ON "permissions" USING btree ("holder_id","created_at");--> statement-breakpoint
CREATE INDEX "permissions_live" ON "permissions" USING btree ("owner_id","holder_id","capability","status");--> statement-breakpoint
CREATE UNIQUE INDEX "permissions_one_pending" ON "permissions" USING btree ("holder_id","owner_id","capability","terms_key") WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE "access_log" ADD CONSTRAINT "access_log_requester_id_user_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_log" ADD CONSTRAINT "access_log_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_log_requester_at" ON "access_log" USING btree ("requester_id","at");--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_username_unique" UNIQUE("username");