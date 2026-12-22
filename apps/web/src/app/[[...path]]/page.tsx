import { notFound } from "next/navigation";
import { ChatApp } from "@/components/ChatApp";
import { parseRoute } from "@/lib/routes";

// Every screen of the app is this one page (ADR-072): ChatApp reads the address and keeps it
// in step, and moves between screens with the History API, so it is never torn down and built
// again on the way. An address that isn't one of the app's is a plain 404 here, before any
// JavaScript; whether the person may see what a valid address names is the API's answer.
export default async function App({ params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params;
  if (!parseRoute(`/${path.join("/")}`)) notFound();
  return <ChatApp />;
}
