// Shapes of the API responses this app reads (see apps/api/src/http/routes/chat.ts).
import type { Feedback } from "./feedback";
import type { Grounding } from "./grounding";
export interface Organization {
  id: string;
  name: string;
  slug: string; // in every address of the app (ADR-072); never changes
  role: string;
}

export interface Conversation {
  id: string;
  title: string;
  workspaceId: string | null;
  updatedAt: string;
}

// Something Atlas worked out from every row of a spreadsheet (the API's tables/query.ts).
export interface Calculation {
  what: string; // "Total of Monthly rent, for each Town"
  where: string[]; // "Manager is Ama Owusu"
  used: number; // rows that went into it, of all the table's rows
  of: number;
  leftOut: string[];
  result: string[];
  columns: string[];
  rows: { number: number; cells: string[] }[]; // the rows behind it, the first 50 at most
}

export interface CitedSource {
  chunkId: string;
  text: string;
  section: string | null;
  page: number | null;
  document: { id: string; name: string };
  calculation?: Calculation | null;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "complete" | "interrupted" | "failed";
  grounding?: Grounding | null; // null for questions, unfinished answers and older answers
  feedback?: Feedback | null; // the reader's thumbs up or down, on finished answers
  citations: { number: number; source: CitedSource | null }[];
}

// The `sources` event: where each numbered source comes from, before the answer arrives.
export interface SourceSummary {
  number: number;
  chunkId: string;
  document: { id: string; name: string };
  workspace: { id: string; name: string };
  section: string | null;
  page: number | null;
}

export interface Workspace {
  id: string;
  name: string;
  visibility: "organization" | "private";
  archivedAt: string | null;
}

// Someone in a workspace's member list, or in the organization's (GET .../members).
export interface Person {
  userId: string;
  email: string;
  displayName: string | null;
}
export interface OrgMember extends Person {
  role: string;
  status: string;
}

// The Team view and joining (apps/api/src/http/routes/members.ts, invitations.ts, ADR-036).
export interface TeamMember extends OrgMember {
  joinedAt: string;
  owner: boolean; // the one accountable person (owner_id), ADR-052
}

export interface Role {
  name: string;
  permissions: string[];
  assignable: boolean; // whether you could give it: it holds no permission you lack
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: string;
  invitedBy: string;
  expiresAt: string;
  // Atlas won't mail this address: it bounced for good, or its owner marked Atlas as spam (ADR-054).
  undeliverable: "bounce" | "complaint" | null;
}

// What an invitation link is for, shown before signing in.
export interface InvitationPreview {
  organizationName: string;
  inviterName: string;
  role: string;
  email: string;
  expiresAt: string;
}

// Documents (see apps/api/src/http/routes/documents.ts, ADR-010 and ADR-011).
export type DocumentStatus = "uploaded" | "processing" | "ready" | "failed";

export interface AtlasDocument {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  failureReason: "unreadable_file" | "no_text" | "too_much_text" | "too_many_scanned_pages" | "processing_error" | null;
  origin: "upload" | "agent" | "google_drive";
  uploadedBy: string | null;
  createdAt: string;
  outdated: boolean; // Atlas reads this type of file better than when it read this one (ADR-064)
  rereading: boolean; // and that is on its way; the document stays searchable meanwhile
  rereadFailed: boolean;
}

// Agents (see apps/api/src/http/routes/agents.ts, ADR-017 and ADR-018).
export type ToolName = "search_documents" | "read_document" | "calculate_table" | "save_note";

export interface Agent {
  id: string;
  name: string;
  description: string | null;
  instructions: string;
  workspaceId: string | null; // null: every workspace the person running it can see
  tools: ToolName[];
  // Runs by itself on each new document in its workspace (ADR-020); runsAsYou: its runs are yours.
  trigger: { event: "document_ready"; runsAsYou: boolean } | null;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = "queued" | "running" | "awaiting_approval" | "completed" | "interrupted" | "failed";

export interface AgentRun {
  id: string;
  agentId: string;
  input: string;
  status: RunStatus;
  output: string | null;
  error: string | null;
  documentId: string | null; // set when a trigger started it for a new document
  startedAt: string;
  finishedAt: string | null;
}

export interface AgentStep {
  position: number;
  kind: "model" | "tool";
  text: string | null;
  tool: string | null;
  args: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error: string | null;
  durationMs: number;
  approval: "pending" | "approved" | "rejected" | "expired" | null;
  decidedAt: string | null;
}

export interface RunDetail {
  run: AgentRun;
  steps: AgentStep[];
  citations: { number: number; source: CitedSource | null }[];
}

export interface AuditPerson {
  id: string;
  email: string | null; // null: the account no longer exists
  displayName: string | null;
}

export interface AuditEvent {
  id: string;
  seq: number;
  occurredAt: string;
  action: string;
  actor: AuditPerson | null;
  subject: AuditPerson | null;
  target: { type: string; id: string } | null;
  metadata: Record<string, unknown>;
  ip: string | null;
}

export type ChainCheck =
  | { valid: true; events: number }
  | { valid: false; events: number; brokenAt: number; reason: "edited" | "missing" | "relinked" };

// Dates read from a document (see apps/api/src/http/routes/dates.ts, ADR-057).
export interface DateExtraction {
  id: string;
  status: "queued" | "reading" | "ready" | "failed";
  failureReason: "too_long" | "processing_error" | null;
  timeZone: string;
  termStart: string | null;
  termEnd: string | null;
  dropped: number;
  // In Google Calendar (ADR-058): which account, and when it was last sent there.
  googleCalendar: { account: string | null; syncedAt: string | null } | null;
  updatedAt: string;
}

export interface ProposedEvent {
  id: string;
  title: string;
  date: string | null;
  weekday: number | null; // 1 Monday … 7 Sunday
  repeatsWeekly: boolean;
  endDate: string | null;
  startTime: string | null; // HH:MM
  endTime: string | null;
  location: string | null;
  chunkId: string | null;
  quote: string;
  confidence: "high" | "medium" | "low";
  status: "proposed" | "approved" | "dismissed";
}
