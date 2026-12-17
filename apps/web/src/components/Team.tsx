"use client";

import { useCallback, useState, type FormEvent } from "react";
import { ApiError, type Api } from "@/lib/api";
import { expiresIn, personName } from "@/lib/onboarding";
import type { Organization, PendingInvitation, Role, TeamMember } from "@/lib/types";
import { AlertIcon, CheckIcon, CloseIcon, LinkIcon, MenuIcon } from "./Icons";

const failure = (err: unknown) => (err instanceof ApiError ? err.message : "Could not reach the server.");

/* ───────────── State ───────────── */

export function useTeam(api: Api, org: Organization | null) {
  const [permissions, setPermissions] = useState<string[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invitations, setInvitations] = useState<PendingInvitation[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const can = useCallback((p: string) => permissions.includes(p), [permissions]);

  // Every time the view opens: people may have joined since.
  const load = useCallback(async () => {
    if (!org) return;
    setError(null);
    try {
      const base = `/organizations/${org.id}`;
      const [detail, m, r] = await Promise.all([
        api.json<{ permissions: string[] }>(base),
        api.json<{ members: TeamMember[] }>(`${base}/members`),
        api.json<{ roles: Role[] }>(`${base}/roles`),
      ]);
      const inv = detail.permissions.includes("member.invite")
        ? (await api.json<{ invitations: PendingInvitation[] }>(`${base}/invitations`)).invitations
        : [];
      setPermissions(detail.permissions);
      setMembers(m.members);
      setRoles(r.roles);
      setInvitations(inv);
      setLoadedFor(org.id);
    } catch {
      setError("The team could not be loaded. Try again in a moment.");
    }
  }, [api, org]);

  async function invite(email: string, role: string): Promise<string> {
    const base = `/organizations/${org!.id}/invitations`;
    const data = await api.json<{ invitation: Omit<PendingInvitation, "invitedBy">; token: string }>(base, {
      method: "POST",
      body: JSON.stringify({ email, role }),
    });
    // Inviting the same address again replaces its invitation.
    setInvitations((list) => [
      { ...data.invitation, invitedBy: "", expiresAt: String(data.invitation.expiresAt), undeliverable: null },
      ...list.filter((i) => i.email !== data.invitation.email),
    ]);
    void api
      .json<{ invitations: PendingInvitation[] }>(base)
      .then((d) => setInvitations(d.invitations))
      .catch(() => undefined);
    return data.token;
  }

  async function revoke(id: string) {
    setError(null);
    try {
      await api.json(`/organizations/${org!.id}/invitations/${id}`, { method: "DELETE" });
      setInvitations((list) => list.filter((i) => i.id !== id));
    } catch (err) {
      setError(failure(err));
    }
  }

  async function changeRole(userId: string, role: string) {
    const before = members;
    setError(null);
    setMembers((list) => list.map((m) => (m.userId === userId ? { ...m, role } : m)));
    try {
      await api.json(`/organizations/${org!.id}/members/${userId}`, { method: "PATCH", body: JSON.stringify({ role }) });
    } catch (err) {
      setMembers(before);
      setError(failure(err));
    }
  }

  async function remove(userId: string) {
    setError(null);
    try {
      await api.json(`/organizations/${org!.id}/members/${userId}`, { method: "DELETE" });
      setMembers((list) => list.filter((m) => m.userId !== userId));
    } catch (err) {
      setError(failure(err));
    }
  }

  // Throws, so the form shows what went wrong where it was chosen. Reloads after: roles and
  // permissions have changed, the caller's own included.
  async function transferOwnership(userId: string): Promise<string> {
    const data = await api.json<{ role: string }>(`/organizations/${org!.id}/owner`, {
      method: "PUT",
      body: JSON.stringify({ userId }),
    });
    await load();
    return data.role;
  }

  // Throws, so the form shows what went wrong where it was typed.
  async function deleteOrganization(name: string) {
    await api.json(`/organizations/${org!.id}`, { method: "DELETE", body: JSON.stringify({ name }) });
  }

  return {
    deleteOrganization,
    transferOwnership,
    loaded: !!org && loadedFor === org.id,
    members,
    invitations,
    roles,
    error,
    can,
    load,
    invite,
    revoke,
    changeRole,
    remove,
  };
}

export type TeamState = ReturnType<typeof useTeam>;

/* ───────────── Sidebar ───────────── */

export function TeamNav({ state, onPicked }: { state: TeamState; onPicked: () => void }) {
  const links = [
    { id: "team-people", label: "People", count: state.members.length },
    ...(state.can("member.invite") ? [{ id: "team-invitations", label: "Invitations", count: state.invitations.length }] : []),
  ];
  return (
    <div className="history">
      <section className="group" aria-labelledby="g-team">
        <h2 id="g-team">Team</h2>
        <ul>
          {links.map((l) => (
            <li key={l.id} className="convo">
              <a className="open team-link" href={`#${l.id}`} onClick={onPicked}>
                {l.label}
                {state.loaded && <span className="count">{l.count}</span>}
              </a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/* ───────────── Main column ───────────── */

interface MainProps {
  state: TeamState;
  org: Organization;
  meId: string;
  onOpenNav: () => void;
  // The organization is gone: pick another, or start a new one.
  onDeleted: () => void;
  // Your own role here changed (you handed the organization on).
  onRoleChanged: (role: string) => void;
}

export function TeamMain({ state, org, meId, onOpenNav, onDeleted, onRoleChanged }: MainProps) {
  const { loaded, members, invitations, roles, error, can } = state;
  const assignable = roles.filter((r) => r.assignable).map((r) => r.name);
  const canGive = (role: string) => assignable.includes(role);
  const owner = members.find((m) => m.owner);
  const nameOf = (userId: string) => {
    const m = members.find((p) => p.userId === userId);
    return m ? personName(m) : null;
  };

  return (
    <main className="chat docs">
      <header className="chat-bar">
        <button type="button" className="icon-btn mobile" onClick={onOpenNav} aria-label="Show navigation">
          <MenuIcon />
        </button>
        <h1 className="title">Team</h1>
      </header>

      <div className="thread docs-page">
        <p className="docs-meta">
          {loaded ? `${members.length} ${members.length === 1 ? "person" : "people"} in ${org.name}.` : `The people in ${org.name}.`}{" "}
          A role decides what each person can do.
        </p>

        {error && (
          <div className="notice" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}

        {loaded && can("member.invite") && <InviteForm state={state} roles={assignable} />}

        {loaded && (
          <section className="ws-section" id="team-people" aria-labelledby="team-people-h">
            <h2 id="team-people-h">People</h2>
            <ul className="doc-list" aria-label="People">
              {members.map((m) => {
                const me = m.userId === meId;
                // Only roles you could give yourself, and never your own row: the API refuses
                // the rest anyway, so the page doesn't offer them.
                // The owner is protected too (they hand the organization on first).
                const manage = !me && !m.owner && can("member.manage_roles") && canGive(m.role);
                const removable = !me && !m.owner && can("member.remove") && canGive(m.role);
                return (
                  <li key={m.userId} className="ws-member team-member">
                    <span className="avatar" aria-hidden="true">
                      {personName(m).charAt(0).toUpperCase()}
                    </span>
                    <span>
                      <b>
                        {personName(m)}
                        {me && <em> (you)</em>}
                      </b>
                      {(m.displayName || m.owner) && (
                        <span>
                          {m.displayName && m.email}
                          {m.displayName && m.owner && " · "}
                          {m.owner && "Owns the organization"}
                        </span>
                      )}
                    </span>
                    {manage ? (
                      <select
                        className="field role-select"
                        value={m.role}
                        onChange={(e) => void state.changeRole(m.userId, e.target.value)}
                        aria-label={`Role of ${personName(m)}`}
                      >
                        {assignable.map((r) => (
                          <option key={r}>{r}</option>
                        ))}
                      </select>
                    ) : (
                      <span className="role">{m.role}</span>
                    )}
                    {removable ? (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => {
                          if (window.confirm(`Remove ${personName(m)} from ${org.name}? They lose access at once.`)) void state.remove(m.userId);
                        }}
                        aria-label={`Remove ${personName(m)} from ${org.name}`}
                        title="Remove"
                      >
                        <CloseIcon />
                      </button>
                    ) : (
                      <span className="icon-spacer" aria-hidden="true" />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {loaded && can("member.invite") && (
          <section className="ws-section" id="team-invitations" aria-labelledby="team-invitations-h">
            <h2 id="team-invitations-h">Invitations</h2>
            {invitations.length === 0 ? (
              <p className="ws-none">No invitations waiting. People you invite appear here until they join.</p>
            ) : (
              <ul className="doc-list" aria-label="Invitations">
                {invitations.map((i) => {
                  const by = i.invitedBy && nameOf(i.invitedBy);
                  return (
                    <li key={i.id} className="ws-member">
                      <span>
                        <b>{i.email}</b>
                        <span>
                          {i.role} · {expiresIn(i.expiresAt)}
                          {by && ` · invited by ${by}`}
                        </span>
                        {i.undeliverable && (
                          <span className="undeliverable">
                            <AlertIcon />
                            {i.undeliverable === "bounce"
                              ? "This address doesn't exist, so the email couldn't be delivered. Check the spelling."
                              : "This person marked Atlas's email as spam, so no more will be sent to them. Invite them again and send the new link yourself."}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void state.revoke(i.id)}
                        aria-label={`Withdraw the invitation to ${i.email}`}
                        title="Withdraw"
                      >
                        <CloseIcon />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {loaded && owner?.userId === meId && (
          <TransferOwnership state={state} org={org} meId={meId} onTransferred={onRoleChanged} />
        )}

        {loaded && can("organization.delete") && <DeleteOrganization state={state} org={org} onDeleted={onDeleted} />}
      </div>
    </main>
  );
}

// The owner only. Closed until asked for, then one choice and one button that says exactly
// what happens. Not a typed name: nothing is lost, and the new owner can hand it back.
function TransferOwnership({
  state,
  org,
  meId,
  onTransferred,
}: {
  state: TeamState;
  org: Organization;
  meId: string;
  onTransferred: (role: string) => void;
}) {
  const candidates = state.members.filter((m) => m.userId !== meId && m.status === "active");
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const person = candidates.find((m) => m.userId === chosen);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!person) return;
    setBusy(true);
    setError(null);
    try {
      onTransferred(await state.transferOwnership(person.userId));
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }

  return (
    <section className="ws-section" aria-labelledby="team-transfer-h">
      <h2 id="team-transfer-h">Transfer ownership</h2>
      <p className="ws-none">
        {candidates.length === 0
          ? `Invite someone first: ${org.name} can only be handed to a person in it.`
          : `Make someone else accountable for ${org.name}. They become an Owner and you become an Admin. Only they can hand it back.`}
      </p>
      {candidates.length > 0 &&
        (!open ? (
          <div>
            <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>
              Transfer ownership…
            </button>
          </div>
        ) : (
          <form className="ws-add delete-form" onSubmit={submit}>
            <label htmlFor="transfer-to">New owner</label>
            <select id="transfer-to" className="field" value={chosen} onChange={(e) => setChosen(e.target.value)} autoFocus>
              <option value="" disabled>
                Choose a person
              </option>
              {candidates.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {personName(m)} ({m.role})
                </option>
              ))}
            </select>
            <div className="delete-actions">
              <button type="submit" className="btn btn-primary" disabled={!person || busy}>
                {busy ? "Transferring…" : person ? `Make ${personName(person)} the owner` : "Transfer ownership"}
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  setOpen(false);
                  setChosen("");
                  setError(null);
                }}
                disabled={busy}
              >
                Cancel
              </button>
            </div>
          </form>
        ))}
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
    </section>
  );
}

// Owners only. Closed until asked for, then the name typed out: a delete this large
// shouldn't be one click away, nor a browser confirm that Enter dismisses.
function DeleteOrganization({ state, org, onDeleted }: { state: TeamState; org: Organization; onDeleted: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim() === org.name;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!matches) return;
    setBusy(true);
    setError(null);
    try {
      await state.deleteOrganization(typed.trim());
      onDeleted();
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }

  return (
    <section className="ws-section danger-zone" aria-labelledby="team-delete-h">
      <h2 id="team-delete-h">Delete organization</h2>
      <p>
        Deletes {org.name} for everyone: its workspaces, documents, conversations, agents and Drive connections. People keep
        their Atlas accounts. It can&apos;t be undone. Files leave backups within 30 days, and the audit log keeps a record that
        the organization was deleted.
      </p>
      {!open ? (
        <div>
          <button type="button" className="btn btn-secondary btn-danger-quiet" onClick={() => setOpen(true)}>
            Delete organization…
          </button>
        </div>
      ) : (
        <form className="ws-add delete-form" onSubmit={submit}>
          <label htmlFor="delete-org-name">
            Type <b>{org.name}</b> to confirm
          </label>
          <input
            id="delete-org-name"
            className="field"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <div className="delete-actions">
            <button type="submit" className="btn btn-destroy" disabled={!matches || busy}>
              {busy ? "Deleting…" : `Delete ${org.name}`}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                setOpen(false);
                setTyped("");
                setError(null);
              }}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
    </section>
  );
}

function InviteForm({ state, roles }: { state: TeamState; roles: string[] }) {
  const fallback = roles.includes("Member") ? "Member" : (roles.at(-1) ?? "");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(fallback);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ email: string; link: string } | null>(null);
  const [copied, setCopied] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const to = email.trim();
    if (!to || !role) return;
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      const token = await state.invite(to, role);
      setSent({ email: to, link: `${window.location.origin}/#invitation=${token}` });
      setCopied(false);
      setEmail("");
    } catch (err) {
      setError(err instanceof ApiError && err.code === "VALIDATION_ERROR" ? "That doesn't look like an email address." : failure(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      // Clipboard refused: the link is lost, but the email was still sent.
    }
  }

  return (
    <section className="ws-section" aria-labelledby="team-invite-h">
      <h2 id="team-invite-h">Invite people</h2>
      <p>They get an email with a link to join. It works for 7 days, and only for the address you enter.</p>
      <form className="ws-add invite-form" onSubmit={submit}>
        <label className="sr-only" htmlFor="invite-email">
          Email address
        </label>
        <input
          id="invite-email"
          className="field"
          type="email"
          placeholder="name@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="off"
          required
        />
        <label className="sr-only" htmlFor="invite-role">
          Role
        </label>
        <select id="invite-role" className="field role-select" value={role} onChange={(e) => setRole(e.target.value)}>
          {roles.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
        <button type="submit" className="btn btn-primary" disabled={busy || !email.trim()}>
          {busy ? "Sending…" : "Send invite"}
        </button>
      </form>
      {error && (
        <div className="notice" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      {sent && (
        <p className="ws-saved invite-sent" role="status">
          <CheckIcon />
          <span>
            Invitation sent to <b>{sent.email}</b>.
          </span>
          <button type="button" className="btn btn-quiet" onClick={() => void copy(sent.link)}>
            {copied ? <CheckIcon /> : <LinkIcon />}
            {copied ? "Link copied" : "Copy link"}
          </button>
        </p>
      )}
    </section>
  );
}
