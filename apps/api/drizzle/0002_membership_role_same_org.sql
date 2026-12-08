-- Reordered by hand: drizzle-kit put the UNIQUE constraint last, but the foreign key
-- needs it to exist first.
ALTER TABLE "roles" ADD CONSTRAINT "roles_id_org_uq" UNIQUE("id","organization_id");--> statement-breakpoint
ALTER TABLE "organization_members" DROP CONSTRAINT "organization_members_role_id_roles_id_fk";--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "org_members_role_same_org_fk" FOREIGN KEY ("role_id","organization_id") REFERENCES "public"."roles"("id","organization_id") ON DELETE restrict ON UPDATE no action;
