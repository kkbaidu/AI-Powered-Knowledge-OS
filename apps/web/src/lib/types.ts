// Shapes of the API responses this app reads (see apps/api/src/http/routes/chat.ts).
export interface Organization {
  id: string;
  name: string;
  role: string;
}

export interface Conversation {
  id: string;
  title: string;
  workspaceId: string | null;
  updatedAt: string;
}

export interface CitedSource {
  chunkId: string;
  text: string;
  section: string | null;
  page: number | null;
  document: { id: string; name: string };
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: "complete" | "interrupted" | "failed";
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
