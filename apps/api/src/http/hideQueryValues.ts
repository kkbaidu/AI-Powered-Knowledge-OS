// An address as it may be recorded, in a log line or a trace (ADR-067). What follows "?" can
// be a secret: Google sends people back with a one-time code there. Names are enough to see
// what a request was, so every value is hidden, not only those on a list of known secrets.
export function hideQueryValues(url: string): string {
  const start = url.indexOf("?");
  if (start === -1) return url;
  const names = url
    .slice(start + 1)
    .split("&")
    .map((pair) => pair.replace(/=.*$/s, "=[REDACTED]"));
  return `${url.slice(0, start)}?${names.join("&")}`;
}
