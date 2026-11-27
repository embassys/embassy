CREATE TABLE "mcp_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"subscription_id" uuid NOT NULL,
	"body" text NOT NULL,
	"attempts" integer NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"event_name" text NOT NULL,
	"resource_id" text NOT NULL,
	"permission_id" text,
	"callback_url" text NOT NULL,
	"secret" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone,
	"observed_status" text,
	"checked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_deliveries" ADD CONSTRAINT "mcp_deliveries_subscription_id_mcp_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."mcp_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD CONSTRAINT "mcp_subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_deliveries_due" ON "mcp_deliveries" USING btree ("finished_at","next_attempt_at");--> statement-breakpoint
CREATE INDEX "mcp_deliveries_subscription" ON "mcp_deliveries" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_credential" ON "mcp_subscriptions" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_resource" ON "mcp_subscriptions" USING btree ("resource_id");--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_permission" ON "mcp_subscriptions" USING btree ("permission_id");--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_checked" ON "mcp_subscriptions" USING btree ("checked_at");