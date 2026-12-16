import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  allowedDevOrigins: ["127.0.0.1"],
  serverExternalPackages: ["pg"],
  async redirects() {
    if (process.env.NODE_ENV !== "development") return [];
    try {
      const origin = new URL(process.env.NEXTAUTH_URL ?? "");
      if (origin.protocol !== "http:" || origin.username || origin.password || origin.search || origin.hash
        || !["/", "/api/auth", "/api/auth/"].includes(origin.pathname)
        || !["localhost", "127.0.0.1"].includes(origin.hostname)) return [];
      return [{
        source: "/entrar",
        has: [{ type: "host" as const, value: origin.hostname === "localhost" ? "127\\.0\\.0\\.1" : "localhost" }],
        destination: `${origin.origin}/entrar`, permanent: false,
      }];
    } catch { return []; }
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
