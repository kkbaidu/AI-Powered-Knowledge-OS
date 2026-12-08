import type { DbExecutor } from "../db/client.js";
import { provisionDefaultRoles } from "../db/provision-roles.js";
import { BusinessRuleError } from "../types/errors.js";
import {
  findRoleIdByName,
  insertMember,
  insertOrganizationIfSlugFree,
} from "./organizations.repository.js";
import type { CreateOrganizationInput } from "./organizations.schemas.js";

const OWNER_ROLE = "Owner";

export interface CreatedOrganization {
  organization: { id: string; name: string; slug: string; createdAt: Date };
  // The caller's role in the new organization.
  role: string;
}

// Organization, default roles and the creator's Owner membership are one unit: all of it
// is saved or none of it is. Without the transaction, a failure halfway would leave an
// organization nobody can manage, holding its slug forever.
export async function createOrganization(
  db: DbExecutor,
  userId: string,
  input: CreateOrganizationInput,
): Promise<CreatedOrganization> {
  return db.transaction(async (tx) => {
    const organization = await insertOrganizationIfSlugFree(tx, {
      name: input.name,
      slug: input.slug,
      ownerId: userId,
    });
    if (!organization) {
      throw new BusinessRuleError("This slug is already taken", "ORGANIZATION_SLUG_TAKEN");
    }

    await provisionDefaultRoles(tx, organization.id);
    const roleId = await findRoleIdByName(tx, organization.id, OWNER_ROLE);
    if (!roleId) throw new Error("Owner role missing after provisioning");

    // owner_id records who is accountable for the organization; permissions come only from
    // the membership's role, so the owner needs a membership like everyone else.
    await insertMember(tx, { organizationId: organization.id, userId, roleId });

    const { id, name, slug, createdAt } = organization;
    return { organization: { id, name, slug, createdAt }, role: OWNER_ROLE };
  });
}
