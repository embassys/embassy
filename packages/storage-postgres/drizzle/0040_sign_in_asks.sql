CREATE TABLE "sign_in_asks" (
	"user_id" text PRIMARY KEY NOT NULL,
	"client_name" text NOT NULL,
	"public_key" text NOT NULL,
	"answer" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sign_in_asks" ADD CONSTRAINT "sign_in_asks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;