import { cookies, headers } from "next/headers";
import { ApiError, extractErrorMessage, readJson } from "./errors";
import { getSetCookies, parseSetCookie } from "./set-cookie";

export const BACKEND_INTERNAL_URL = (
  process.env.BACKEND_INTERNAL_URL || "http://localhost:4000"
).replace(/\/+$/, "");

export type QueryValue = string | number | boolean | null | undefined;

export interface ServerFetchInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** JSON-serialised unless it is FormData / string. */
  body?: unknown;
  query?: Record<string, QueryValue>;
  headers?: Record<string, string>;
  /** Forward the incoming request's cookies (default true). */
  forwardCookies?: boolean;
  /** Return the raw Response instead of parsed JSON (non-2xx still throws). */
  raw?: boolean;
}

export function buildPath(path: string, query?: Record<string, QueryValue>): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path;
}

const FORWARDED_HEADERS = ["user-agent"];

/**
 * Client-IP headers for backend calls: the backend trusts x-giapha-client-ip only together with
 * x-giapha-edge-secret = EDGE_SHARED_SECRET. The IP comes from the incoming request (on Vercel,
 * x-forwarded-for / x-real-ip are platform-set); client-sent x-giapha-* values are never forwarded.
 */
export function edgeHeadersFrom(incoming: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  const ip = incoming.get("x-forwarded-for")?.split(",")[0]?.trim() || incoming.get("x-real-ip")?.trim();
  if (ip) out["x-giapha-client-ip"] = ip;
  const secret = process.env.EDGE_SHARED_SECRET;
  if (secret) out["x-giapha-edge-secret"] = secret;
  return out;
}

/**
 * Server-side call to the NestJS backend (`BACKEND_INTERNAL_URL/v1/...`), forwarding the incoming
 * request's cookies. `Set-Cookie` from the backend is applied to the response only where Next allows
 * it (server actions / route handlers); in Server Components the write is silently skipped
 * (proxy.ts owns refresh there).
 */
export async function serverFetch<T = unknown>(path: string, init: ServerFetchInit = {}): Promise<T> {
  const res = await serverFetchResponse(path, init);
  if (init.raw) return res as unknown as T;
  return (await readJson(res)) as T;
}

export async function serverFetchResponse(path: string, init: ServerFetchInit = {}): Promise<Response> {
  const cookieStore = await cookies();
  const reqHeaders: Record<string, string> = { ...(init.headers ?? {}) };

  if (init.forwardCookies !== false) {
    const cookieHeader = cookieStore
      .getAll()
      .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
      .join("; ");
    if (cookieHeader) reqHeaders.cookie = cookieHeader;
  }
  try {
    const incoming = await headers();
    for (const name of FORWARDED_HEADERS) {
      const v = incoming.get(name);
      if (v && !reqHeaders[name]) reqHeaders[name] = v;
    }
    Object.assign(reqHeaders, edgeHeadersFrom(incoming));
  } catch {
    // outside a request scope
  }

  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    if (typeof FormData !== "undefined" && init.body instanceof FormData) {
      body = init.body;
    } else if (typeof init.body === "string") {
      body = init.body;
      reqHeaders["content-type"] ??= "application/json";
    } else {
      body = JSON.stringify(init.body);
      reqHeaders["content-type"] = "application/json";
    }
  }

  const url = `${BACKEND_INTERNAL_URL}/v1${buildPath(path.startsWith("/") ? path : `/${path}`, init.query)}`;
  const res = await fetch(url, {
    method: init.method ?? (body !== undefined ? "POST" : "GET"),
    headers: reqHeaders,
    body,
    cache: "no-store",
  });

  for (const raw of getSetCookies(res.headers)) {
    const parsed = parseSetCookie(raw);
    if (!parsed) continue;
    try {
      cookieStore.set(parsed.name, parsed.value, parsed.options);
    } catch {
      // Server Component: cookies are read-only here
    }
  }

  if (!res.ok) {
    const data = await readJson(res);
    throw new ApiError(res.status, extractErrorMessage(data, `Request failed (${res.status})`), data);
  }
  return res;
}
