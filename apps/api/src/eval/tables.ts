// Measures how often a question about a spreadsheet gets the right figure (ADR-062): the
// real model fills in the form, the real code runs it, and the result is compared with one
// computed here another way. Needs only GEMINI_API_KEY; not part of CI, because it calls Gemini.
//
//   pnpm --filter @atlas/api eval:tables
import { setTimeout as sleep } from "node:timers/promises";
import { createGeminiChat } from "../ai/geminiChat.js";
import type { HistoryMessage } from "../chat/prompt.js";
import { config } from "../config.js";
import { parseCsv } from "../ingestion/csv.js";
import { planCalculation, type FoundTable } from "../tables/calculate.js";

// The same sheet every time: 240 branches and a total row, which must not be counted.
interface Branch {
  name: string;
  town: string;
  manager: string;
  rent: number;
  staff: number;
  ends: string;
  status: string;
}
const TOWNS = ["Accra", "Tema", "Kumasi", "Ho", "Cape Coast", "Tamale"];
const MANAGERS = ["Ama Owusu", "Kofi Mensah", "Esi Boateng", "Yaw Darko", "Efua Asante"];
let state = 7n;
const random = (below: number) => {
  state = (state * 1103515245n + 12345n) % 2147483648n;
  return Number(state >> 8n) % below;
};
const two = (n: number) => String(n).padStart(2, "0");
const branches: Branch[] = Array.from({ length: 240 }, (_, i) => ({
  name: `Branch ${i + 1}`,
  town: TOWNS[random(6)]!,
  manager: MANAGERS[random(5)]!,
  rent: 600 + random(3000),
  staff: 2 + random(30),
  ends: `${2026 + random(4)}-${two(1 + random(12))}-${two(1 + random(28))}`,
  status: ["Active", "Active", "Active", "Notice given", "Expired"][random(5)]!,
}));

const number = (n: number) => n.toLocaleString("en-US");
const usd = (n: number) => `$${number(n)}`;
const add = (of: Branch[], key: "rent" | "staff" = "rent") => of.reduce((sum, b) => sum + b[key], 0);
const most = (key: "town" | "manager", value: "rent" | "staff", of = branches) =>
  [...new Set(of.map((b) => b[key]))].map((name) => ({ name, total: add(of.filter((b) => b[key] === name), value) })).sort((a, b) => b.total - a.total)[0]!;

const before = branches.filter((b) => b.manager === "Ama Owusu" && b.ends < "2027-07-01");
const perTown: HistoryMessage[] = [
  { role: "user", content: "What do we pay in rent in each town?" },
  { role: "assistant", content: "The total monthly rent for each town is as follows: ..." },
];
// null: nothing should be worked out.
const CASES: { question: string; want: string | null; history?: HistoryMessage[] }[] = [
  { question: "What do we pay in rent each month across all branches?", want: usd(add(branches)) },
  { question: "How many branches do we have in Tema?", want: number(branches.filter((b) => b.town === "Tema").length) },
  { question: "How much is the monthly rent for the branches Ama runs?", want: usd(add(branches.filter((b) => b.manager === "Ama Owusu"))) },
  { question: "Which branch has the highest rent?", want: usd(Math.max(...branches.map((b) => b.rent))) },
  { question: "What's the priciest branch in Kumasi?", want: usd(Math.max(...branches.filter((b) => b.town === "Kumasi").map((b) => b.rent))) },
  { question: "How many leases end before July 2027?", want: number(branches.filter((b) => b.ends < "2027-07-01").length) },
  { question: "How many leases end in 2028?", want: number(branches.filter((b) => b.ends.startsWith("2028")).length) },
  { question: "Which manager looks after the most staff?", want: `${most("manager", "staff").name}: ${number(most("manager", "staff").total)}` },
  { question: "Rent per town please", want: `${most("town", "rent").name}: ${usd(most("town", "rent").total)}` },
  { question: "How many branches pay more than $3,000 and have given notice?", want: number(branches.filter((b) => b.rent > 3000 && b.status === "Notice given").length) },
  { question: "List every expired lease in Ho", want: `${branches.filter((b) => b.status === "Expired" && b.town === "Ho").length} rows` },
  { question: "How many different towns are we in?", want: "6 different values" },
  { question: "Which lease runs out first?", want: branches.map((b) => b.ends).sort()[0]! },
  { question: "How many branches are not active?", want: number(branches.filter((b) => b.status !== "Active").length) },
  { question: "What does Branch 17 pay?", want: "1 row" },
  { question: "And only for leases ending before July 2027 that Ama looks after?", want: `${most("town", "rent", before).name}: ${usd(most("town", "rent", before).total)}`, history: perTown },
  { question: "What is our refund policy?", want: null },
  { question: "What is the total electricity bill?", want: null },
];

const csv = [
  "Branch,Town,Manager,Monthly rent,Staff,Lease ends,Status",
  ...branches.map((b) => [b.name, b.town, b.manager, `"${usd(b.rent)}"`, b.staff, b.ends, b.status].join(",")),
  `Total,,,"${usd(add(branches))}",,,`,
].join("\n");
const blocks = parseCsv(Buffer.from(csv));
const table: FoundTable = {
  columns: blocks[0]!.rows!.columns,
  sheet: null,
  foundBy: "",
  document: { id: "", name: "branches.csv" },
  rows: blocks.flatMap((b) => b.rows!.rows.map((r) => ({ ...r, chunkId: "" }))),
};

if (!config.gemini.apiKey) throw new Error("GEMINI_API_KEY is not set");
const chatModel = createGeminiChat({ apiKey: config.gemini.apiKey });
const totals = { right: 0, "no figure": 0, WRONG: 0 };
const times: number[] = [];
const ask = async ({ question, want, history = [] }: (typeof CASES)[number]) => {
  const started = Date.now();
  const { worked } = await planCalculation(chatModel, question, [table], history, new AbortController().signal);
  times.push(Date.now() - started);
  const got = worked?.calculation.result.join(" / ") ?? null;
  const right = want === null ? got === null : got !== null && ` ${got} `.includes(` ${want} `);
  // A missing figure is safe: the question is answered from passages, with a warning. A wrong one isn't.
  const outcome = right ? "right" : got === null ? "no figure" : "WRONG";
  totals[outcome]++;
  if (!right) console.log(`${outcome}: ${question}\n  wanted ${want}, got ${got?.slice(0, 120)} (${worked?.calculation.what}; ${worked?.calculation.where.join(", ")})`);
};
// Three at a time, inside free-tier requests per minute.
for (let i = 0; i < CASES.length; i += 3) {
  if (i > 0) await sleep(9_000);
  await Promise.all(CASES.slice(i, i + 3).map(ask));
}
times.sort((a, b) => a - b);
console.table({ ...totals, "median ms": times[times.length >> 1], "slowest ms": times.at(-1) });
