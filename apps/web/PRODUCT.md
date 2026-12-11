# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two audiences, weighted equally (confirmed 2026-12-11):

- **Staff at an organization** who look things up in their organization's documents during the workday: policies, runbooks, specs, READMEs. They ask a question, read the answer, and check the cited passage before acting on it.
- **Reviewers of the project** (hiring managers, engineers) who open it to judge whether it is a serious, shippable product.

## Product Purpose

Atlas is a multi-tenant knowledge platform. Members of an organization upload documents; a worker chunks and embeds them; hybrid search (meaning and keyword) finds passages; AI chat answers questions from those passages, streams the answer, and cites each source by number. Success: a person gets an answer they can trust because every claim points to a passage they can open and read.

## Positioning

Answers are grounded and checkable: each numbered citation opens the exact passage (document, section, page) the answer used, and the person only sees documents their organization and workspace permissions allow.

## Operating Context

Used at a desk during work, in a browser, alongside the documents themselves. Conversations are kept and revisited. Answers often quote commands, settings, and steps.

## Capabilities and Constraints

- Sign in (email + password; refresh cookie restores the session).
- Conversations: list, open, start new, delete; titles come from the first question.
- Ask: answer streams in; the `sources` event arrives first, then tokens; Stop interrupts; statuses complete / interrupted / failed.
- Citations: numbered; a saved answer shows the passage text; a live answer shows only where it comes from until saved; a source may be deleted or no longer visible.
- Questions are capped at 2,000 characters.
- One organization shown (the first one); no workspace switcher, no document upload UI in the web app yet.
- Stack: Next.js 16 app router, React 19, plain CSS, no component library.

## Brand Commitments

- The name **Atlas**. No visual commitments: the look is fully open (confirmed 2026-12-11).
- Must not feel playful: no gradients, glows, cute illustration, or emoji.
- Standing preference (2026-12-11): the category-standard chat layout, executed at the craft level of **Claude.ai** and **Vercel / v0**. Familiar on purpose; quality is the differentiator.

## Evidence on Hand

Real content only: the repository's own docs are the seeded documents (README, ADRs). No customers, testimonials, or metrics exist; none may be invented.

## Product Principles

1. Trust is earned by showing the source, not by sounding confident.
2. The answer and its evidence are read together.
3. Calm, serious tool: the interface gets out of the way of reading.
4. Every decision is explainable (it is also a learning project).
