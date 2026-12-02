import type { NextConfig } from "next";

const backendUrl = (process.env.BACKEND_INTERNAL_URL || "http://localhost:4000").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  // Pin the workspace root: a stray lockfile in a parent directory otherwise makes Turbopack
  // infer the wrong root and serve 404s for every page in dev.
  turbopack: { root: __dirname },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
  },
  async redirects() {
    // PR #3 served the assistant at /tra-cuu-ai; the route is /ai-advisor (spec AC24).
    return [
      { source: "/tra-cuu-ai", destination: "/ai-advisor", permanent: true },
      { source: "/tra-cuu-ai/:path*", destination: "/ai-advisor", permanent: true },
    ];
  },
  async rewrites() {
    return [
      // Server-to-server / AI-service-only routes are never reachable through the browser proxy (404).
      { source: "/api/v1/internal/:path*", destination: "/__not-found" },
      { source: "/api/v1/ai/:path*", destination: "/__not-found" },
      { source: "/api/v1/:path*", destination: `${backendUrl}/v1/:path*` },
    ];
  },
};

export default nextConfig;
