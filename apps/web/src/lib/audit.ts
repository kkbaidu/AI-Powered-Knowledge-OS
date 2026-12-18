import type { AuditEvent, AuditPerson, ChainCheck } from "./types";

// One line of the audit log, as a sentence: plain text with the names set apart, so the
// screen can make them stand out without parsing anything.
export type Part = string | { name: string };

// The rail's filters. Each is a group of actions the API accepts as a prefix.
export const AUDIT_FILTERS = [
  { id: "", label: "All activity" },
  { id: "member.", label: "Members" },
  { id: "invitation.", label: "Invitations" },
  { id: "workspace.", label: "Workspaces" },
  { id: "document.", label: "Documents" },
  { id: "agent.", label: "Agents" },
  { id: "drive.", label: "Google Drive" },
  { id: "organization.", label: "Organization" },
] as const;

export function personName(p: AuditPerson | null): string {
  if (!p) return "Someone";
  return p.displayName ?? p.email ?? "A deleted account";
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const fromTo = (v: unknown) => {
  const c = v as { from?: unknown; to?: unknown } | undefined;
  return { from: str(c?.from), to: str(c?.to) };
};
const tool = (v: unknown) => str(v).replaceAll("_", " ") || "an";

export function describeEvent(e: AuditEvent): Part[] {
  const m = e.metadata;
  const who: Part = { name: personName(e.actor) };
  const subject: Part = { name: personName(e.subject) };
  const name: Part = { name: str(m.name) };
  const workspace: Part = { name: str(m.workspace) || "a workspace" };

  switch (e.action) {
    case "organization.created":
      return [who, " created the organization ", name];
    case "organization.updated": {
      const { from, to } = fromTo(m.name);
      return [who, " renamed the organization from ", { name: from }, " to ", { name: to }];
    }
    case "organization.ownership_transferred":
      return [who, " made ", subject, " the owner"];
    case "invitation.created":
      return [who, " invited ", { name: str(m.email) }, ` as ${str(m.role)}`];
    case "invitation.revoked":
      return [who, " cancelled the invitation for ", { name: str(m.email) }];
    case "invitation.accepted":
      return [who, ` joined as ${str(m.role)}`];
    case "member.role_changed": {
      const { from, to } = fromTo(m.role);
      return [who, " changed ", subject, `’s role from ${from} to ${to}`];
    }
    case "member.removed":
      return [who, " removed ", subject, ` (${str(m.role)})`];
    case "member.left":
      return [who, " left the organization"];
    case "workspace.created":
      return [who, " created the workspace ", name, m.visibility === "private" ? " (private)" : ""];
    case "workspace.updated":
      return [who, ...workspaceChanges(m, workspace)];
    case "workspace.member_added":
      return [who, " added ", subject, " to ", workspace];
    case "workspace.member_removed":
      return [who, " removed ", subject, " from ", workspace];
    case "document.uploaded":
      return m.origin === "agent"
        ? [who, " approved an agent saving ", name, " to ", workspace]
        : [who, " uploaded ", name, " to ", workspace];
    case "document.deleted":
      return [who, " deleted ", name];
    case "document.reprocessed":
      return m.name ? [who, " had ", name, " read again"] : [who, ` had ${m.count === 1 ? "1 document" : `${Number(m.count)} documents`} read again in `, workspace];
    case "agent.created":
      return [who, " created the agent ", name];
    case "agent.updated":
      return [who, " changed the agent ", name];
    case "agent.deleted":
      return [who, " deleted the agent ", name];
    case "agent.trigger_enabled":
      return [who, " set ", name, " to run on new documents"];
    case "agent.trigger_disabled":
      return [who, " stopped ", name, " running on new documents"];
    case "agent.action_approved":
      return [who, ` approved an agent’s ${tool(m.tool)} action`];
    case "agent.action_declined":
      return [who, ` declined an agent’s ${tool(m.tool)} action`];
    case "drive.connected":
      return [who, m.reconnected ? " connected Google Drive again for " : " connected Google Drive to ", workspace, ` as ${str(m.googleEmail)}`];
    case "drive.folder_chosen":
      return [who, " chose the Drive folder ", { name: str(m.folder) }, " for ", workspace];
    case "drive.disconnected":
      return [who, " disconnected Google Drive from ", workspace];
    default:
      return [who, ` ${e.action}`];
  }
}

// "renamed the workspace Policies to Handbook and made it private": every change, in one line.
function workspaceChanges(m: Record<string, unknown>, workspace: Part): Part[] {
  const out: Part[] = [];
  const and = () => out.length > 0 && out.push(" and");
  if (m.name) {
    const { from, to } = fromTo(m.name);
    out.push(" renamed the workspace ", { name: from }, " to ", { name: to });
  }
  const it = () => (out.length > 0 ? [" it"] : [" ", workspace]);
  if (m.visibility) {
    and();
    out.push(" made", ...it(), fromTo(m.visibility).to === "private" ? " private" : " visible to everyone");
  }
  const archived = m.archived as { to?: boolean } | undefined;
  if (archived) {
    and();
    out.push(archived.to ? " archived" : " restored", ...it());
  }
  return out.length > 0 ? out : [" changed ", workspace];
}

export function chainSummary(check: ChainCheck): string {
  const count = `${check.events} ${check.events === 1 ? "event" : "events"}`;
  if (check.valid) return `Intact: ${count} checked, none changed or removed.`;
  const what = { edited: "was changed", missing: "is missing", relinked: "was replaced" }[check.reason];
  return `Event ${check.brokenAt} ${what} after it was recorded. ${count} before it are intact.`;
}
