// Google Calendar, as the API describes it (apps/api/src/http/routes/calendar.ts, ADR-058).

export interface CalendarState {
  available: boolean; // set up on this server
  connection: { googleEmail: string; status: "active" | "needs_reconnect"; connectedAt: string } | null;
}

export interface ReturnTo {
  organizationId: string;
  workspaceId: string;
  documentId: string;
}

// Back from Google: the dates the person was adding, and why connecting didn't work, if it didn't.
export interface CalendarReturn {
  to: ReturnTo | null;
  error: string | null;
}

export function calendarReturn(hash: string): CalendarReturn | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const error = params.get("calendar-error");
  if (params.get("calendar") !== "connected" && !error) return null;
  const [organizationId, workspaceId, documentId] = ["org", "workspace", "document"].map((k) => params.get(k));
  return { to: organizationId && workspaceId && documentId ? { organizationId, workspaceId, documentId } : null, error: error || null };
}

const RETURN_ERRORS: Record<string, string> = {
  cancelled: "Connecting Google Calendar was cancelled.",
  calendar_not_granted: "Google didn't give Atlas access to Calendar. Connect again and leave the Calendar box ticked.",
  unavailable: "Google Calendar isn't set up on this server.",
};

export const calendarErrorText = (code: string) => RETURN_ERRORS[code] ?? "Connecting Google Calendar didn't work. Try again.";
