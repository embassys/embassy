CREATE TABLE "device_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"capability" text NOT NULL,
	"question" jsonb NOT NULL,
	"public_key" text NOT NULL,
	"answer" text,
	"holder_id" text NOT NULL,
	"client_id" text NOT NULL,
	"permission_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "device_asks" ADD CONSTRAINT "device_asks_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_asks" ADD CONSTRAINT "device_asks_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_asks" ADD CONSTRAINT "device_asks_holder_id_user_id_fk" FOREIGN KEY ("holder_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_asks" ADD CONSTRAINT "device_asks_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "public"."permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_asks_device" ON "device_asks" USING btree ("owner_id","connection_id","created_at");--> statement-breakpoint
CREATE INDEX "device_asks_permission" ON "device_asks" USING btree ("permission_id");--> statement-breakpoint
CREATE INDEX "device_asks_expires" ON "device_asks" USING btree ("expires_at");