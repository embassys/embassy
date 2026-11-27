ALTER TABLE "device_joins" ALTER COLUMN "passkey_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "device_keys" ALTER COLUMN "passkey_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "device_keys_credential" ON "device_keys" USING btree ("user_id","credential_id");