/** Error thrown by serverFetch / apiFetch for any non-2xx backend response. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** Backend errors use `{ error }` (legacy route-handler shape); Nest defaults use `{ message }`. */
export function extractErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const b = body as { error?: unknown; message?: unknown };
    if (typeof b.error === "string" && b.error) return b.error;
    if (typeof b.message === "string" && b.message) return b.message;
    if (Array.isArray(b.message) && typeof b.message[0] === "string") return b.message[0];
  }
  return fallback;
}

export function errorMessage(err: unknown, fallback = "Đã xảy ra lỗi."): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
