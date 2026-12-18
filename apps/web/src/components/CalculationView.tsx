import type { Calculation } from "@/lib/types";
import { SheetTable } from "./SheetView";

// How Atlas got a figure: what it worked out, under which conditions, from how many rows,
// what it left out, and the rows themselves, so a person can check it (ADR-062).
export function CalculationView({ calculation }: { calculation: Calculation }) {
  const { what, where, used, of, leftOut, result, columns, rows } = calculation;
  const groups = result.length > 1 ? result.map(split) : [];
  // Rankings list "Row 12: $900": the table below already shows those rows.
  const ranked = groups.length > 0 && groups.every(([name]) => /^Row \d+$/.test(name));
  return (
    <>
      <p className="calc-what">
        {what}
        {where.length > 0 && `, where ${where.join(" and ")}`}
      </p>
      <p className="calc-result">{ranked ? `${rows.length} rows` : (result[0] ?? "").replace(/^Row \d+: /, "")}</p>
      {groups.length > 0 && !ranked && (
        <ul className="calc-groups">
          {groups.slice(1).map(([name, value]) => (
            <li key={name}>
              <span>{name}</span>
              <b>{value}</b>
            </li>
          ))}
        </ul>
      )}
      <p className="calc-basis">
        {used === of ? `All ${count(of)} rows.` : `${count(used)} of the table’s ${count(of)} rows.`}
        {leftOut.length > 0 && ` Left out: ${leftOut.join("; ")}.`}
      </p>
      {rows.length > 0 && (
        <>
          <p className="passage-label">{rows.length < used ? `First ${rows.length} of ${count(used)} rows used` : "Rows used"}</p>
          <div className="sheet-passage" role="region" aria-label="Rows used" tabIndex={0}>
            <SheetTable columns={columns} rows={rows} />
          </div>
        </>
      )}
    </>
  );
}

const count = (n: number) => n.toLocaleString("en-US");
// "Cape Coast: $88,161", where the name may hold a colon of its own.
const split = (line: string): [string, string] => {
  const at = line.lastIndexOf(": ");
  return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 2)];
};
