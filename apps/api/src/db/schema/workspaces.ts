import {
  foreignKey,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { organizationMembers, organizations, timestamps, users } from "./identity.js";

// organization: every member of the organization can see it.
// private: only its workspace_members, plus anyone with workspace.manage.
export const workspaceVisibility = pgEnum("workspace_visibility", ["organization", "private"]);

/* ───────────── workspaces ───────────── */
export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    // Not unique: a "name taken" error would reveal that a private workspace exists.
    name: text("name").notNull(),
    visibility: workspaceVisibility("visibility").notNull().default("organization"),
    // null = in use. Archiving keeps the content and can be undone.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    // SET NULL: the workspace outlives the person who created it
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("workspaces_organization_id_idx").on(t.organizationId),
    index("workspaces_created_by_idx").on(t.createdBy),
    // target for composite foreign keys (see roles_id_org_uq)
    unique("workspaces_id_org_uq").on(t.id, t.organizationId),
  ],
);

/* ───────────── workspace_members ───────────── */
// Who can see a private workspace. There is no role here: what someone may DO comes from
// their organization role.
export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id").notNull(),
    userId: uuid("user_id").notNull(),
    // Repeated from the workspace so both foreign keys below can include it.
    organizationId: uuid("organization_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("workspace_members_org_user_idx").on(t.organizationId, t.userId),
    foreignKey({
      name: "workspace_members_workspace_same_org_fk",
      columns: [t.workspaceId, t.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
    }).onDelete("cascade"),
    // Points at the organization MEMBERSHIP, not the user. Only members of the same
    // organization can be added, and leaving the organization removes the person from its
    // workspaces, with no application code to forget.
    foreignKey({
      name: "workspace_members_org_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [organizationMembers.organizationId, organizationMembers.userId],
    }).onDelete("cascade"),
  ],
);
