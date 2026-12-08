import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { organizationMembers, organizations, roles, sessions, users } from "../db/schema/index.js";
import { signAccessToken } from "../auth/accessTokens.js";
import { generateRefreshToken, hashRefreshToken } from "../auth/tokens.js";
import { createOrganization } from "../organizations/organizations.service.js";
import { testAuthConfig } from "./auth.js";
import { unique } from "./integration.js";

// Signed-in users and organizations for integration tests. Call cleanup() in afterAll.
export function tenantFixtures(db: Database) {
  const createdUserIds: string[] = [];

  async function signedInUser() {
    const [user] = await db
      .insert(users)
      .values({ email: `${unique("tenant")}@example.com`, status: "active" })
      .returning();
    createdUserIds.push(user!.id);
    const [session] = await db
      .insert(sessions)
      .values({
        userId: user!.id,
        refreshTokenHash: hashRefreshToken(generateRefreshToken()),
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    const token = await signAccessToken({ userId: user!.id, sessionId: session!.id }, testAuthConfig);
    return { userId: user!.id, email: user!.email, sessionId: session!.id, token };
  }

  async function orgOwnedByNewUser(name = "Acme") {
    const owner = await signedInUser();
    const { organization } = await createOrganization(db, owner.userId, { name, slug: unique("acme") });
    return { owner, orgId: organization.id };
  }

  async function roleId(orgId: string, name: string) {
    const [role] = await db
      .select()
      .from(roles)
      .where(and(eq(roles.organizationId, orgId), eq(roles.name, name)));
    return role!.id;
  }

  async function addMember(orgId: string, role: string) {
    const user = await signedInUser();
    await db
      .insert(organizationMembers)
      .values({ organizationId: orgId, userId: user.userId, roleId: await roleId(orgId, role) });
    return user;
  }

  async function cleanup() {
    if (createdUserIds.length === 0) return;
    // organizations.owner_id is RESTRICT, so organizations go first.
    await db.delete(organizations).where(inArray(organizations.ownerId, createdUserIds));
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }

  return { signedInUser, orgOwnedByNewUser, roleId, addMember, cleanup };
}
