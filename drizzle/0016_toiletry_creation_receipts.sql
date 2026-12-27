CREATE TABLE "toiletry_creation_receipts" (
	"owner_id" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"original_name" text NOT NULL,
	"original_qty" integer NOT NULL,
	"original_pack_last" boolean NOT NULL,
	"original_scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "toiletry_creation_receipts_pk" PRIMARY KEY("owner_id","intent_id"),
	CONSTRAINT "toiletry_creation_receipts_name_valid" CHECK (btrim("toiletry_creation_receipts"."original_name") = "toiletry_creation_receipts"."original_name" and char_length("toiletry_creation_receipts"."original_name") between 1 and 120),
	CONSTRAINT "toiletry_creation_receipts_qty_range" CHECK ("toiletry_creation_receipts"."original_qty" between 1 and 999),
	CONSTRAINT "toiletry_creation_receipts_scope_known" CHECK ("toiletry_creation_receipts"."original_scope" in ('this-trip', 'remember'))
);
--> statement-breakpoint
ALTER TABLE "toiletry_creation_receipts" ADD CONSTRAINT "toiletry_creation_receipts_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "toiletry_creation_receipts" ADD CONSTRAINT "toiletry_creation_receipts_trip_fk" FOREIGN KEY ("trip_id","owner_id") REFERENCES "public"."trips"("id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "toiletry_creation_receipts_trip_idx" ON "toiletry_creation_receipts" USING btree ("trip_id","owner_id");