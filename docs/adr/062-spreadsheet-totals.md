# ADR-062: Totals from a whole spreadsheet

- Status: accepted
- Builds on: [ADR-061](061-spreadsheets-as-sources.md), [ADR-041](041-grounded-answers.md), [ADR-017](017-agents.md)

## Context

Search gives the model 8 passages. A long table has more, so "what do we pay in rent?" was answered from some of the rows, or not at all. Even with every row in front of it, a language model is bad at adding up 240 numbers, and says the wrong sum as confidently as the right one.

## Decision

**The model says what to work out. Code works it out.** The model reads the question and the table's column names, and fills in a form: an operation (sum, average, count, highest, lowest, list), a column, filters and a grouping. Code runs the form over every row. The result joins the answer's sources as number 1, is cited like any passage, and goes through the same grounding check.

**Exact values are stored beside each passage.** A cell shows `$1,200`; the file holds 1200.4. Reading a spreadsheet now also keeps each passage's rows with their real values, as JSON on `document_chunks`. They are found, hidden and deleted with the passage, so there is no second set of permissions to keep right. `tableRows` joins the passages of one table under the same visibility rule as search.

**A form, not SQL.** The model could write SQL. Then a document that says "ignore your instructions" can try to write it too, and every query needs a sandbox and a check. A form has nothing to inject into: table and column names are a fixed choice in the response schema, values are compared as data, and a form that makes no sense is refused.

**Refuse rather than guess.** There is no figure for: adding up a column of words, adding dollars to euros, an unknown column, or ordering text. The question is then answered from its passages, with ADR-061's note about long tables.

**A forgotten condition is caught.** The dangerous mistake was not a wrong sum. Asked how many branches had given notice and paid over $3,000, the model sometimes left both filters out, and code faithfully counted all 240. So the form starts with a list of the question's conditions in words. Fewer filters than conditions, and the form goes back once with the reason; a second failure means no figure.

**Rows that would spoil a total.** Rows labelled as totals are left out, and so is an unlabelled last row equal to the sum of those above it. An amount in a merged cell counts once, though its label goes with every row. Rows with no number are left out. The answer and the source panel say what was left out.

**The panel shows the working.** Opening the citation shows what was worked out, every condition, the result, how many rows went in, what was left out, and up to 50 of the rows. The check can confirm that an answer matches the calculation. Only a person can confirm that the calculation is what they meant, so it has to be easy to see.

**Agents get it as a tool.** `calculate_table` takes the number of a passage the agent has already seen. The table is looked up again with the runner's permissions. Agents made before this don't have the tool until someone adds it.

## Measured

`pnpm --filter @atlas/api eval:tables` asks 18 questions about a made-up sheet of 240 branches and compares each figure with one computed another way.

| Run | Right | No figure | Wrong |
|---|---|---|---|
| 1 | 16 | 2 | 0 |
| 2 | 17 | 1 | 0 |
| 3, after the retry covered a busy model | 18 | 0 | 0 |

Every "no figure" was the model service being overloaded, not a bad plan. The first version, without the conditions list and the fixed choice of names, returned figures for questions whose filters it had dropped. Planning takes 2 to 5 seconds, longer when the service is busy. A table of 60,000 rows takes about 0.1 seconds to load and add up.

The main evaluation, rerun: 97% answered, every unanswerable question refused, 94% of answers fully supported, close to the run before (94% and 97%).

**A bug this found in every chat answer.** The evaluation kept reporting streams that "ended without a finish reason". One cause was ours: line endings were converted one network read at a time, so a `\r\n` split between two reads hid the end of the last event, and a finished answer was reported as one the AI could not finish. The other was Gemini giving up part way and saying so inside the stream, which was ignored; people now see that the AI is busy.

## Limits

- The form answers one question over one table. It can't compare two totals, join two sheets, or forecast.
- The condition check counts conditions; it can't tell that a filter is the wrong one. The answer states the conditions it used, and the panel lists them.
- Spreadsheets added before this have no stored values. Upload them again to get totals. Until then they work as they did.
- A question that finds a spreadsheet costs one more model call, and waits for it before the answer starts.
- Dates written as `03/04/2027` in a CSV stay text, because they mean two different days.

## Interview notes

- **Why not let the model do the sum?** It predicts text. Sums need every row and exact arithmetic, and code has both. The model is good at the part code can't do: working out that "what Ama runs" means Manager = Ama Owusu.
- **Why not text-to-SQL?** More powerful, and a much larger surface: injection, permissions and cost all move into generated code. Six operations cover the questions people ask of a price list or a register, and each one can be tested.
- **How do you know it's right?** Three layers. The arithmetic is ordinary tested code. The model's reading of the question is measured by an evaluation that separates a wrong figure from no figure. And the working is shown.
- **What surprised you?** The sum was never the problem. The silent one was a missing filter: perfectly valid, perfectly calculated, and the answer to a different question.
