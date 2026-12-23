/** An error whose message is meant for people: what happened and what to do about it. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, code = 'invalid') => new ApiError(400, code, message);
export const forbidden = (message = 'Your role does not allow this.') => new ApiError(403, 'forbidden', message);
export const notFound = (message = 'Not found.') => new ApiError(404, 'not-found', message);
export const conflict = (message: string, code = 'conflict', details?: Record<string, unknown>) =>
  new ApiError(409, code, message, details);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
