const FLUTTERWAVE_BASE_URL = "https://api.flutterwave.com/v3";

export interface FlutterwaveResponse<T = unknown> {
  status: string;
  message: string;
  data: T;
}

export class FlutterwaveError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly requestRejected = false,
  ) {
    super(message);
    this.name = "FlutterwaveError";
  }
}

export function getFlutterwaveSecretKey(): string | undefined {
  return process.env.FLUTTERWAVE_SECRET_KEY?.trim() || process.env.FLW_SECRET_KEY?.trim();
}

export function getFlutterwaveSecretHash(): string | undefined {
  return process.env.FLUTTERWAVE_SECRET_HASH?.trim() || process.env.FLW_WEBHOOK_SECRET_HASH?.trim();
}

export async function flutterwaveFetch<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<FlutterwaveResponse<T>> {
  const secretKey = getFlutterwaveSecretKey();
  if (!secretKey) {
    throw new FlutterwaveError("FLUTTERWAVE_SECRET_KEY is not set");
  }

  const response = await fetch(`${FLUTTERWAVE_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new FlutterwaveError(
      error instanceof Error ? `Invalid Flutterwave response: ${error.message}` : "Invalid Flutterwave response",
    );
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    !("status" in payload) ||
    typeof payload.status !== "string"
  ) {
    throw new FlutterwaveError("Flutterwave returned an invalid response.");
  }
  const result = payload as FlutterwaveResponse<T>;
  if (!response.ok || result.status !== "success") {
    throw new FlutterwaveError(
      typeof result.message === "string"
        ? result.message
        : `Flutterwave request failed with status ${response.status}`,
      response.status,
      response.ok || (response.status >= 400 && response.status < 500),
    );
  }

  return result;
}

export async function flutterwaveGetRaw<T = unknown>(path: string): Promise<T> {
  const secretKey = getFlutterwaveSecretKey();
  if (!secretKey) {
    throw new FlutterwaveError("FLUTTERWAVE_SECRET_KEY is not set");
  }

  const response = await fetch(`${FLUTTERWAVE_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new FlutterwaveError(
      error instanceof Error ? `Invalid Flutterwave response: ${error.message}` : "Invalid Flutterwave response",
      response.status,
    );
  }

  if (!response.ok) {
    const message = typeof payload === "object" && payload !== null &&
      "message" in payload && typeof payload.message === "string"
      ? payload.message
      : `Flutterwave request failed with status ${response.status}`;
    throw new FlutterwaveError(message, response.status, true);
  }

  return payload as T;
}

export function flutterwavePost<T = unknown>(path: string, body: unknown) {
  return flutterwaveFetch<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export function flutterwaveGet<T = unknown>(path: string) {
  return flutterwaveFetch<T>(path, { method: "GET" });
}

export function flutterwavePut<T = unknown>(path: string, body?: unknown) {
  return flutterwaveFetch<T>(path, {
    method: "PUT",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
