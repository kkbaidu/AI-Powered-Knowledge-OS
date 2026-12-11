// Sidebar groups, the way chat apps date a history: Today, Yesterday, Previous 7 days,
// Previous 30 days, then one group per month. Days are counted on the local calendar,
// not in 24-hour blocks, so something from 11 pm is "Yesterday" at 1 am.
export interface Dated {
  updatedAt: string;
}

const DAY = 86_400_000;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function dateLabel(iso: string, now: Date = new Date()): string {
  const when = new Date(iso);
  const days = Math.round((startOfDay(now) - startOfDay(when)) / DAY);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  const sameYear = when.getFullYear() === now.getFullYear();
  return when.toLocaleDateString("en", { month: "long", ...(sameYear ? {} : { year: "numeric" }) });
}

// Keeps the incoming order (the API sends newest first) and starts a new group whenever
// the label changes.
export function groupByDate<T extends Dated>(items: T[], now: Date = new Date()): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = dateLabel(item.updatedAt, now);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}
