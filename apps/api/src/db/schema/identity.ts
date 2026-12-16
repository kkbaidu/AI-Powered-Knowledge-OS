import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  inet,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// timestamptz everywhere: stored as a UTC instant, rendered per client timezone.
// NOTE: $onUpdate is applied by Drizzle only; raw SQL updates bypass it.
export const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const userStatus = pgEnum("user_status", [
  "pending_verification",
  "active",
  "suspended",
]);

export const memberStatus = pgEnum("member_status", ["active", "suspended"]);

/* ───────────── users ───────────── */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    // nullable: OAuth-only users have no password
    passwordHash: text("password_hash"),
    displayName: text("display_name"),
    status: userStatus("status").notNull().default("pending_verification"),
    ...timestamps,
  },
  (t) => [
    // case-insensitive uniqueness: A@x.com and a@x.com are the same account
    uniqueIndex("users_email_lower_uq").on(sql`lower(${t.email})`),
  ],
);

/* ───────────── sessions ───────────── */
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // CASCADE: a session has no meaning without its user
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // SHA-256 of the refresh token; the raw token is never stored
    refreshTokenHash: text("refresh_token_hash").notNull(),
    // hash before the last rotation, used for refresh-token reuse detection
    previousTokenHash: text("previous_token_hash"),
    deviceInfo: text("device_info"),
    ipAddress: inet("ip_address"),
    revoked: boolean("revoked").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // hot path: POST /auth/refresh looks up by hash
    uniqueIndex("sessions_refresh_token_hash_uq").on(t.refreshTokenHash),
    // reuse detection looks up by the previous hash
    index("sessions_previous_token_hash_idx").on(t.previousTokenHash),
    // "list/revoke all my sessions", and FK cascade performance
    index("sessions_user_id_idx").on(t.userId),
    // cleanup job: delete expired sessions
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

/* ───────────── organizations ───────────── */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    // RESTRICT: a user who owns an org cannot be deleted until ownership is
    // transferred. Deletion must be a conscious act.
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("organizations_slug_uq").on(t.slug),
    index("organizations_owner_id_idx").on(t.ownerId),
  ],
);

/* ───────────── permissions (global catalogue) ───────────── */
export const permissions = pgTable(
  "permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(), // resource.action, e.g. document.read
    description: text("description"),
  },
  (t) => [uniqueIndex("permissions_name_uq").on(t.name)],
);

/* ───────────── roles (per organization) ───────────── */
export const roles = pgTable(
  "roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // CASCADE: deleting an org removes its roles
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // true for the defaults copied in at org creation
    isDefault: boolean("is_default").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("roles_org_name_uq").on(t.organizationId, t.name),
    // id is already unique; this pair exists only so organization_members can
    // reference it (a foreign key target must be declared unique)
    unique("roles_id_org_uq").on(t.id, t.organizationId),
  ],
);

/* ───────────── role_permissions (many-to-many) ───────────── */
export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
    permissionId: uuid("permission_id")
      .notNull()
      .references(() => permissions.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.roleId, t.permissionId] }),
    // PK covers lookups by role; this covers "which roles have permission X"
    index("role_permissions_permission_id_idx").on(t.permissionId),
  ],
);

/* ───────────── organization_members ───────────── */
export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // foreign key declared below, together with organization_id
    roleId: uuid("role_id").notNull(),
    status: memberStatus("status").notNull().default("active"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    // a user can be a member of an org only once
    uniqueIndex("org_members_org_user_uq").on(t.organizationId, t.userId),
    // "which orgs does this user belong to" (the unique index leads with org)
    index("org_members_user_id_idx").on(t.userId),
    index("org_members_role_id_idx").on(t.roleId),
    // Tenant isolation: the role must belong to the SAME organization as the
    // membership. A foreign key on role_id alone would accept any org's role.
    // RESTRICT: a role cannot be deleted while members still hold it.
    foreignKey({
      name: "org_members_role_same_org_fk",
      columns: [t.roleId, t.organizationId],
      foreignColumns: [roles.id, roles.organizationId],
    }).onDelete("restrict"),
  ],
);

/* ───────────── organization_invitations ───────────── */
// Holds pending invitations only: accepting or revoking one deletes its row.
export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // normalised (trimmed, lowercase) by the request schema
    email: text("email").notNull(),
    // foreign key declared below, together with organization_id
    roleId: uuid("role_id").notNull(),
    // SHA-256 of the invitation token; the raw token is never stored
    tokenHash: text("token_hash").notNull(),
    // an invitation is only as good as its inviter, so it goes when they do
    invitedBy: uuid("invited_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("org_invitations_token_hash_uq").on(t.tokenHash),
    // one pending invitation per person: inviting again replaces the old one
    uniqueIndex("org_invitations_org_email_uq").on(t.organizationId, t.email),
    // FK cascade performance
    index("org_invitations_role_id_idx").on(t.roleId),
    index("org_invitations_invited_by_idx").on(t.invitedBy),
    // Same tenant rule as organization_members: the role must be from this organization.
    foreignKey({
      name: "org_invitations_role_same_org_fk",
      columns: [t.roleId, t.organizationId],
      foreignColumns: [roles.id, roles.organizationId],
    }).onDelete("cascade"),
  ],
);

// One-time links sent by email: confirming an address, and resetting a password (ADR-038).
export const accountTokenPurpose = pgEnum("account_token_purpose", ["verify_email", "reset_password"]);

export const accountTokens = pgTable(
  "account_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    purpose: accountTokenPurpose("purpose").notNull(),
    // SHA-256 of the token, as for refresh tokens: the link works, the stored value doesn't.
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("account_tokens_token_hash_uq").on(t.tokenHash),
    // A new link replaces the person's earlier one of the same kind.
    index("account_tokens_user_purpose_idx").on(t.userId, t.purpose),
  ],
);

/* ───────────── oauth identities ───────────── */
// A way to sign in other than a password: one row per account at an outside provider.
// Matched by the provider's subject (its stable user id), never by email: an address can
// change or be given to someone else, a subject cannot (ADR-039).
export const oauthProvider = pgEnum("oauth_provider", ["google"]);

export const oauthIdentities = pgTable(
  "oauth_identities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: oauthProvider("provider").notNull(),
    subject: text("subject").notNull(),
    // The address the provider gave when linked; for people reading the table, not matching.
    email: text("email").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // sign-in looks up by (provider, subject)
    uniqueIndex("oauth_identities_provider_subject_uq").on(t.provider, t.subject),
    // one account at each provider per person
    uniqueIndex("oauth_identities_user_provider_uq").on(t.userId, t.provider),
  ],
);
