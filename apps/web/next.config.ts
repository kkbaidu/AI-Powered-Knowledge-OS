import type { NextConfig } from "next";

// Where the browser's /api/v1 requests go. The browser only ever talks to this app, so
// the API needs no CORS, and the refresh cookie (SameSite=Strict, path /api/v1/auth)
// works unchanged: to the browser it is all one origin.
const API_URL = process.env.ATLAS_API_URL ?? "http://localhost:4000";

const config: NextConfig = {
  poweredByHeader: false,
  experimental: {
    // The proxy gives up after 30 s by default. An agent run may take up to 90 s before it
    // answers (ADR-017), so the proxy must wait longer than the API's own limit.
    proxyTimeout: 120_000,
  },
  async rewrites() {
    return [{ source: "/api/v1/:path*", destination: `${API_URL}/api/v1/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" }, // no clickjacking via iframes
        ],
      },
    ];
  },
};

export default config;
