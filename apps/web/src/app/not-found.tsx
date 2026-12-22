import Link from "next/link";
import { Logo } from "@/components/Icons";

// An address that isn't one of Atlas's. A link from the API that no longer matches anything
// lands here too, so the way out goes to the start, which opens your last organization.
export default function NotFound() {
  return (
    <main className="login">
      {/* Rendered here rather than as metadata, which the root layout's title replaces once the page loads. */}
      <title>Page not found · Atlas</title>
      <div className="panel">
        <div className="heading">
          <Logo size={40} />
          <h1>Page not found</h1>
          <p>This address isn&apos;t part of Atlas. Check the link, or start from your conversations.</p>
        </div>
        <Link className="btn btn-primary" href="/">
          Go to Atlas
        </Link>
      </div>
    </main>
  );
}
