import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/LegalPage";
import { contactLine, operatorName } from "@/lib/legal";

export const metadata: Metadata = { title: "Terms of use · Atlas" };

// Plain terms for the first pilot teams (ADR-050). A draft until a legal review.
export default function Terms() {
  return (
    <LegalPage title="Terms of use" other={{ href: "/privacy", label: "Privacy notice" }}>
      <p>
        These terms are between you and {operatorName()}, who runs Atlas. By creating an account or using Atlas, you agree to
        them. If you use Atlas for an organization, you agree on its behalf and confirm you may.
      </p>

      <h2>Atlas is in its first release</h2>
      <p>
        Atlas is offered to a small number of pilot teams. It may change, be unavailable at times, or lose features. There is no
        guaranteed uptime yet. You&apos;ll be told before anything that affects your data.
      </p>

      <h2>Your content stays yours</h2>
      <p>
        You keep all rights to the documents you add and the questions you ask. You allow Atlas to store and process them only to
        provide the service, as the <Link href="/privacy">privacy notice</Link> describes. Only add documents you have the right
        to share with your organization and with the services Atlas uses.
      </p>

      <h2>Answers can be wrong</h2>
      <p>
        Atlas answers from your documents and shows its sources, and it says when it can&apos;t find an answer. It can still
        misread a document or a scan, or miss a passage. Check the cited source before relying on an answer, especially for legal,
        financial, medical or safety decisions. An answer isn&apos;t professional advice.
      </p>

      <h2>Using Atlas fairly</h2>
      <ul>
        <li>Keep your sign-in to yourself, and tell us if you think someone else has used it.</li>
        <li>Don&apos;t try to reach other organizations&apos; data, or test Atlas&apos;s security without permission.</li>
        <li>Don&apos;t upload unlawful content, or use Atlas to harm or deceive anyone.</li>
        <li>Don&apos;t overload the service, or use it to build a competing one.</li>
      </ul>

      <h2>Ending</h2>
      <p>
        You can stop using Atlas at any time, and an owner can delete the organization and its data. An account that breaks these
        terms may be suspended, with notice where possible.
      </p>

      <h2>Liability</h2>
      <p>
        Atlas is provided as it is. To the extent the law allows, {operatorName()} isn&apos;t liable for indirect losses, or for
        decisions made on an answer without checking its source. Nothing here limits liability that can&apos;t be limited by law.
      </p>

      <h2>Changes and contact</h2>
      <p>
        If these terms change in a way that matters, organization owners are told by email before it takes effect. Questions go to{" "}
        {contactLine()}.
      </p>
    </LegalPage>
  );
}
