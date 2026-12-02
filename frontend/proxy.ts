import { jwtVerify } from "jose";
import { type NextRequest, NextResponse } from "next/server";
import { getSetCookies, parseSetCookie } from "@/lib/api/set-cookie";

const ACCESS_COOKIE = "gp_at";
const REFRESH_COOKIE = "gp_rt";
const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || "http://localhost:4000").replace(/\/+$/, "");
const accessSecret = process.env.JWT_ACCESS_SECRET;
const secretKey = accessSecret ? new TextEncoder().encode(accessSecret) : null;

/**
 * Client IP for the backend's per-IP rate limits. On Vercel, x-forwarded-for / x-real-ip are set
 * by the platform (client values are overwritten). The backend trusts x-giapha-client-ip only
 * together with x-giapha-edge-secret = EDGE_SHARED_SECRET (same value on both sides).
 */
const CLIENT_IP_HEADER = "x-giapha-client-ip";
const EDGE_SECRET_HEADER = "x-giapha-edge-secret";
const edgeSecret = process.env.EDGE_SHARED_SECRET;

function clientIp(h: Headers): string | null {
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || h.get("x-real-ip")?.trim() || null;
}

/** Copies the request headers, replacing any client-sent x-giapha-* values with ours. */
function withEdgeHeaders(source: Headers): Headers {
  const out = new Headers(source);
  out.delete(CLIENT_IP_HEADER);
  out.delete(EDGE_SECRET_HEADER);
  const ip = clientIp(source);
  if (ip) out.set(CLIENT_IP_HEADER, ip);
  if (edgeSecret) out.set(EDGE_SECRET_HEADER, edgeSecret);
  return out;
}

interface AccessClaims {
  sub: string;
  role: "admin" | "editor" | "member" | "user";
  /** profile complete */
  pc: boolean;
  sid: string;
}

async function verifyAccess(token: string | undefined): Promise<AccessClaims | null> {
  if (!token || !secretKey) return null;
  try {
    const { payload } = await jwtVerify(token, secretKey, { algorithms: ["HS256"] });
    if (typeof payload.sub !== "string" || typeof payload.sid !== "string") return null;
    return payload as unknown as AccessClaims;
  } catch {
    return null;
  }
}

/** Refresh only where the response can carry cookies to the browser and the user is navigating (D2). */
function isRefreshEligible(request: NextRequest): boolean {
  const h = request.headers;
  const isPrefetch =
    h.get("next-router-prefetch") === "1" ||
    h.get("purpose") === "prefetch" ||
    (h.get("sec-purpose") ?? "").includes("prefetch");
  if (isPrefetch) return false;
  const path = request.nextUrl.pathname;
  if (path.startsWith("/api/v1")) return false;
  if (path.startsWith("/api/chat")) return true;
  if (h.get("next-action")) return true; // server action
  if (h.get("rsc") === "1") return true; // RSC navigation
  if (h.get("sec-fetch-dest") === "document") return true;
  return (h.get("accept") ?? "").includes("text/html");
}

/** DB health probe (replaces the PGRST205 profiles probe); successful results are cached for 30 s. */
let dbHealthyUntil = 0;
async function isDatabaseReady(): Promise<boolean> {
  if (Date.now() < dbHealthyUntil) return true;
  try {
    const res = await fetch(`${BACKEND_URL}/v1/health/db`, { cache: "no-store" });
    if (res.ok) dbHealthyUntil = Date.now() + 30_000;
    return res.ok;
  } catch {
    return false;
  }
}

function forwardHeaders(request: NextRequest): Record<string, string> {
  const out: Record<string, string> = {};
  const ua = request.headers.get("user-agent");
  if (ua) out["user-agent"] = ua;
  const ip = clientIp(request.headers);
  if (ip) out[CLIENT_IP_HEADER] = ip;
  if (edgeSecret) out[EDGE_SECRET_HEADER] = edgeSecret;
  return out;
}

async function refreshSession(
  request: NextRequest,
  refreshToken: string,
): Promise<{ setCookies: string[]; accessToken: string | null }> {
  try {
    const res = await fetch(`${BACKEND_URL}/v1/auth/refresh`, {
      method: "POST",
      headers: { ...forwardHeaders(request), cookie: `${REFRESH_COOKIE}=${encodeURIComponent(refreshToken)}` },
      cache: "no-store",
    });
    const setCookies = getSetCookies(res.headers);
    if (!res.ok) return { setCookies, accessToken: null };
    const access = setCookies.map(parseSetCookie).find((c) => c?.name === ACCESS_COOKIE);
    return { setCookies, accessToken: access?.value || null };
  } catch {
    return { setCookies: [], accessToken: null };
  }
}

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;

  // Never proxied to the backend from the browser (also blocked in next.config rewrites).
  if (path.startsWith("/api/v1/internal") || path.startsWith("/api/v1/ai")) {
    return new NextResponse(null, { status: 404 });
  }
  // /api/v1/* is rewritten to the backend (next.config.ts): no token refresh here, but the
  // rewrite must carry the client IP + edge secret (request header override).
  if (path.startsWith("/api/v1")) {
    return NextResponse.next({ request: { headers: withEdgeHeaders(request.headers) } });
  }

  if (!secretKey) {
    if (path !== "/missing-db-config") {
      const url = request.nextUrl.clone();
      url.pathname = "/missing-db-config";
      return NextResponse.redirect(url);
    }
    return NextResponse.next();
  }

  // ---- session: verify gp_at locally (D3), refresh via gp_rt when allowed
  let claims = await verifyAccess(request.cookies.get(ACCESS_COOKIE)?.value);
  let setCookies: string[] = [];
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value;
  if (!claims && refreshToken && isRefreshEligible(request)) {
    const refreshed = await refreshSession(request, refreshToken);
    setCookies = refreshed.setCookies;
    if (refreshed.accessToken) {
      claims = await verifyAccess(refreshed.accessToken);
    }
    // Rewrite the request cookie header so RSC / actions / route handlers see the new session.
    for (const raw of setCookies) {
      const c = parseSetCookie(raw);
      if (!c) continue;
      if (c.value && c.options.maxAge !== 0) request.cookies.set(c.name, c.value);
      else request.cookies.delete(c.name);
    }
  }

  const finish = (response: NextResponse) => {
    for (const raw of setCookies) response.headers.append("set-cookie", raw);
    return response;
  };
  const redirectTo = (pathname: string) => {
    const url = request.nextUrl.clone();
    url.pathname = pathname;
    return finish(NextResponse.redirect(url));
  };

  const isProtectedPath = path.startsWith("/dashboard");
  const isLoginPage = path.startsWith("/login");
  const isCompleteProfilePage = path.startsWith("/complete-profile");

  if ((isProtectedPath || isLoginPage || isCompleteProfilePage) && !(await isDatabaseReady())) {
    return redirectTo("/setup");
  }

  if ((isProtectedPath || isCompleteProfilePage) && !claims) {
    return redirectTo("/login");
  }

  if (claims && (isProtectedPath || isCompleteProfilePage || isLoginPage)) {
    if (claims.role !== "admin") {
      const missingProfileInfo = !claims.pc;
      if (missingProfileInfo && (isProtectedPath || isLoginPage)) return redirectTo("/complete-profile");
      // Members with a complete profile may still open /complete-profile to fill in
      // branch/generation they chose to add later ("sẽ bổ sung sau").
    } else if (isCompleteProfilePage) {
      return redirectTo("/dashboard");
    }
  }

  // Redirect users who are already logged in away from the login page
  if (isLoginPage && claims) return redirectTo("/dashboard");

  return finish(NextResponse.next({ request: { headers: request.headers } }));
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
    // Every backend rewrite, even paths ending in an image extension (edge headers above).
    "/api/v1/:path*",
  ],
};
