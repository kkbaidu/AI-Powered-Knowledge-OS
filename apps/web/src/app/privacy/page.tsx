import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/LegalPage";
import { contactLine, operatorName } from "@/lib/legal";

export const metadata: Metadata = { title: "Privacy notice · Atlas" };

// Every statement here is something the code or infrastructure does (ADR-050). Change the
// system, change this page.
export default function Privacy() {
  return (
    <LegalPage title="Privacy notice" other={{ href: "/terms", label: "Terms of use" }}>
      <p>
        Atlas answers questions from your organization&apos;s documents, with sources. This notice says what Atlas keeps, where,
        who it&apos;s shared with, and how to have it deleted. Atlas is run by {operatorName()}. Write to {contactLine()} with
        any question or request about your data.
      </p>

      <h2>What Atlas keeps</h2>
      <ul>
        <li>
          <b>Your account:</b> your name, email address, and either a password (stored only as a one-way hash) or the
          Google account you sign in with.
        </li>
        <li>
          <b>Sign-in sessions:</b> the device and IP address of each session, deleted 30 days after its last use. Resetting your
          password ends every other session.
        </li>
        <li>
          <b>What your organization adds:</b> the documents you upload or sync, their text, the questions you ask, the answers and
          their sources, ratings and flags, and agents and their runs.
        </li>
        <li>
          <b>Google Drive, if connected:</b> the Google account&apos;s email address and an encrypted access token. Atlas reads only
          the folder you choose, never writes to Drive, and copies its supported files into the workspace.
        </li>
        <li>
          <b>Google Calendar, if connected:</b> the Google account&apos;s email address and an encrypted access token, yours alone.
          Atlas can only make calendars of its own and change the events in them; it can&apos;t see your other calendars or
          events. When you add a document&apos;s dates, Google receives each event&apos;s title, time, place and the words it
          came from. Disconnecting ends Atlas&apos;s access; the calendars it made stay yours.
        </li>
        <li>
          <b>An audit log</b> of who did what in an organization: sign-ins, invitations, role changes, uploads, deletions. It
          holds names, email addresses and IP addresses, never document text.
        </li>
        <li>
          <b>Emails Atlas sends you:</b> the address, the subject and whether it was delivered. The body is deleted once sent.
        </li>
        <li>
          <b>Server logs</b> for 30 days, for running and fixing the service. They don&apos;t contain document text, and
          passwords and tokens are removed from them.
        </li>
      </ul>

      <h2>How it&apos;s used</h2>
      <p>
        Only to run Atlas for your organization: to search your documents, answer questions, send the emails you expect (such as
        invitations and password resets), keep the service secure, and fix it. Atlas doesn&apos;t sell data, show ads, or use your
        documents or questions to train AI models.
      </p>

      <h2>Google Gemini</h2>
      <p>
        Atlas uses Google&apos;s Gemini API to read and answer. Google receives the text of your documents to index them, scanned pages
        and the images you add to read them, each question with the passages that may answer it, and a document&apos;s text when you ask Atlas to find its dates. Atlas uses Gemini as a paid service,
        under which Google doesn&apos;t use this content to improve its products. Google may process it outside the European
        Union.
      </p>

      <h2>Where it&apos;s kept</h2>
      <p>
        On Amazon Web Services in the eu-north-1 region (Stockholm, Sweden): the database, the files and the backups. Email is
        sent through Amazon SES in the same region.
      </p>

      <h2>Who can see it</h2>
      <p>
        People in your organization, as their role and workspaces allow. The operator of Atlas only when needed to keep the
        service running, at your request, or where the law requires it. Amazon Web Services and Google process data for Atlas as
        described above, and no one else.
      </p>

      <h2>Cookies and storage</h2>
      <p>
        One cookie keeps you signed in, for up to 30 days. Short-lived cookies protect signing in with Google and connecting
        Drive. Your browser also remembers which organization you used last. There are no analytics, advertising or tracking
        cookies.
      </p>

      <h2>Deleting data</h2>
      <ul>
        <li>Documents and conversations can be deleted at any time in the app.</li>
        <li>
          The owner of an organization can delete it, with everything in it, from the Team page. It leaves the app at once, and
          leaves the backups within 30 days. The audit log keeps a record that it was deleted, and its earlier events.
        </li>
        <li>
          You can delete your account under Your account, in the menu, or from the first screen if you&apos;re in no
          organization. It takes your conversations and agent runs with it. Documents and agents you added stay with their
          organization, no longer naming you. Atlas deletes the Google tokens you connected, and asks Google to end its access
          unless someone else connected the same Google account. If you own an organization, hand it to someone else or delete it first.
        </li>
      </ul>

      <h2>Your rights</h2>
      <p>
        You can download a copy of your data at any time under Your account: one file with your account, organizations and
        roles, conversations (with the name, section and page of each source an answer cited), ratings, agent runs and
        sign-ins. It doesn&apos;t include the text of your organization&apos;s documents, which belong to the organization.
      </p>
      <p>
        You can also ask us to correct your data, to delete it, or object to how it&apos;s used. Write to {contactLine()}.
        You can also complain to your data protection authority.
      </p>

      <h2>Changes</h2>
      <p>
        If this notice changes in a way that matters, organization owners are told by email before it takes effect. See also the{" "}
        <Link href="/terms">terms of use</Link>.
      </p>
    </LegalPage>
  );
}
