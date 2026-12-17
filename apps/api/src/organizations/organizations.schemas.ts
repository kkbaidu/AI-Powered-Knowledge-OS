import { z } from "zod";

// The slug goes into URLs, so the alphabet is small: lowercase letters, digits and single
// hyphens between them. Uppercase is rejected rather than silently changed, so the client
// always gets back exactly the slug it sent. The client supplies it (a form can suggest one
// from the name); deriving it here would fail for names with no Latin letters.
const slug = z
  .string()
  .min(3)
  .max(50)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase letters, digits and single hyphens");

const name = z.string().trim().min(1).max(100);

// No ownerId here: the owner is always the authenticated caller, never client input.
export const createOrganizationBody = z.object({
  name,
  slug,
});

export type CreateOrganizationInput = z.output<typeof createOrganizationBody>;

// Only the name can change. Changing a slug would break every saved link to the organization.
export const updateOrganizationBody = z.object({ name });

// Roles are named, not referenced by id: names are unique within an organization, and the
// lookup is always scoped to it.
export const changeMemberRoleBody = z.object({ role: z.string().min(1).max(100) });

// Deleting needs the organization's name typed out: a confirmation a stray click or a
// replayed request can't give. Compared exactly, as shown, after trimming.
export const deleteOrganizationBody = z.object({ name });

export const transferOwnershipBody = z.object({ userId: z.uuid() });
