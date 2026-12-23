import type { Job } from '../../shared/api.ts';

const BASE = '/api/v1';

/** An answer the server refused, with a message that can be shown as it is. */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let signedOut: () => void = () => {};
/** Called when the server no longer knows the session. */
export function onSignedOut(listener: () => void): void {
  signedOut = listener;
}

async function failure(response: Response): Promise<ApiFailure> {
  const body = (await response.json().catch(() => null)) as { error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
  const error = body?.error;
  if (!error) return new ApiFailure(response.status, 'unavailable', 'The application is not answering. It may be restarting, try again in a moment.');
  if (error.code === 'signed-out') signedOut();
  return new ApiFailure(response.status, error.code, error.message, error.details);
}

async function send(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(BASE + path, init).catch((error: unknown) => {
    if (init.signal?.aborted) throw error;
    throw new ApiFailure(0, 'offline', "Can't reach the application. Check your connection and try again.");
  });
  if (!response.ok) throw await failure(response);
  return response;
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, signal: signal ?? null };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return (await (await send(path, init)).json()) as T;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => call<T>('GET', path, undefined, signal),
  post: <T>(path: string, body?: unknown) => call<T>('POST', path, body),
  put: <T>(path: string, body?: unknown) => call<T>('PUT', path, body),
  patch: <T>(path: string, body?: unknown) => call<T>('PATCH', path, body),
  delete: <T>(path: string, body?: unknown) => call<T>('DELETE', path, body),
  url: (path: string) => BASE + path,
};

/** Sends a file and reports how much of it is already there. */
export function upload(method: 'POST' | 'PUT', path: string, file: Blob, onProgress?: (part: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(method, BASE + path);
    request.setRequestHeader('content-type', 'application/octet-stream');
    request.upload.onprogress = (event) => event.lengthComputable && onProgress?.(event.loaded / event.total);
    request.onerror = () => reject(new ApiFailure(0, 'offline', 'The upload was interrupted. Check your connection and try again.'));
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve();
      else void failure(new Response(request.responseText, { status: request.status || 500 })).then(reject);
    };
    request.send(file);
  });
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const serverPath = (serverId: string, rest = '') => `/servers/${encodeURIComponent(serverId)}${rest}`;

export const jobPath = (job: Pick<Job, 'id'>) => `/jobs/${encodeURIComponent(job.id)}`;
