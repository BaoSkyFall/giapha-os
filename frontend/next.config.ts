import type { NextConfig } from "next";

const backendUrl = (process.env.BACKEND_INTERNAL_URL || "http://localhost:4000").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
      },
    ],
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
