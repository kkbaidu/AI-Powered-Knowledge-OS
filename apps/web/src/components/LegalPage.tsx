import Link from "next/link";
import type { ReactNode } from "react";
import { LEGAL, legalIsFinal } from "@/lib/legal";

// The privacy notice and terms: plain reading pages, reachable without signing in.
export function LegalPage({ title, other, children }: { title: string; other: { href: string; label: string }; children: ReactNode }) {
  return (
    <main className="legal">
      <nav className="legal-nav" aria-label="Legal">
        <Link href="/">Atlas</Link>
        <Link href={other.href}>{other.label}</Link>
      </nav>
      <article>
        <h1>{title}</h1>
        <p className="legal-updated">Last updated {LEGAL.updated}</p>
        {!legalIsFinal() && (
          <p className="legal-draft" role="note">
            This is a draft. Who runs Atlas and how to reach them are still to be filled in, and it hasn&apos;t had a legal review.
          </p>
        )}
        {children}
      </article>
    </main>
  );
}
