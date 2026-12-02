"use client";

import { ApiError, extractErrorMessage, readJson } from "./errors";

/** Browser base: Next rewrites `/api/v1/:path*` → `BACKEND_INTERNAL_URL/v1/:path*` (D1). */
const API_BASE = "/api/v1";

type QueryValue = string | number | boolean | null | undefined;

export interface ApiFetchInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** JSON-serialised unless it is FormData. */
  body?: unknown;
  query?: Record<string, QueryValue>;
  headers?: Record<string, string>;
  /** Skip the 401 → refresh → retry cycle (login / refresh / logout calls). */
  noRefresh?: boolean;
  signal?: AbortSignal;
}

let refreshInFlight: Promise<boolean> | null = null;

/** Single-flight refresh: concurrent 401s share one POST /auth/refresh (D2). */
export function refreshSession(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = fetch(`${API_BASE}/auth/refresh`, {
      method: "POST",
      credentials: "same-origin",
    })
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

function toUrl(path: string, query?: Record<string, QueryValue>): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  if (!query) return `${API_BASE}${p}`;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return `${API_BASE}${p}${qs ? `?${qs}` : ""}`;
}

async function send(path: string, init: ApiFetchInit): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    if (init.body instanceof FormData) {
      body = init.body;
    } else {
      body = JSON.stringify(init.body);
      headers["content-type"] = "application/json";
    }
  }
  return fetch(toUrl(path, init.query), {
    method: init.method ?? (body !== undefined ? "POST" : "GET"),
    headers,
    body,
    credentials: "same-origin",
    signal: init.signal,
  });
}

/** Raw response (after one refresh+retry on 401). Never throws for HTTP errors. */
export async function apiFetchResponse(path: string, init: ApiFetchInit = {}): Promise<Response> {
  let res = await send(path, init);
  if (res.status === 401 && !init.noRefresh && (await refreshSession())) {
    res = await send(path, init);
  }
  return res;
}

/** Browser call to the backend; throws ApiError (message = backend `{ error }`) on non-2xx. */
export async function apiFetch<T = unknown>(path: string, init: ApiFetchInit = {}): Promise<T> {
  const res = await apiFetchResponse(path, init);
  const data = await readJson(res);
  if (!res.ok) {
    throw new ApiError(res.status, extractErrorMessage(data, `Request failed (${res.status})`), data);
  }
  return data as T;
}

/** Drop-in `fetch` for authenticated same-origin `/api/v1/*` (or `/api/chat*`) calls: one refresh + retry on 401. */
export async function authedFetch(input: string, init?: RequestInit): Promise<Response> {
  const opts: RequestInit = { credentials: "same-origin", ...init };
  let res = await fetch(input, opts);
  if (res.status === 401 && (await refreshSession())) {
    res = await fetch(input, opts);
  }
  return res;
}
