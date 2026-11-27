CREATE TABLE "contact_preferences" (
	"address_hash" text PRIMARY KEY NOT NULL,
	"blocked_all" boolean DEFAULT false NOT NULL,
	"blocked_askers" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
