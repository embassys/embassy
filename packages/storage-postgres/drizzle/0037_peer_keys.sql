CREATE TABLE "peer_keys" (
	"server" text NOT NULL,
	"kid" text NOT NULL,
	"public_key" text NOT NULL,
	"status" text NOT NULL,
	"signs" boolean DEFAULT false NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "peer_keys_server_kid_pk" PRIMARY KEY("server","kid")
);
