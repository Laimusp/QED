/**
 * Shared HTTP error carried from server services to `http.ts` without coupling services back to `app.ts`.
 */
export class HttpError extends Error {
  constructor(public readonly status: number, public readonly body: unknown) {
    super(bodyMessage(body));
    this.name = 'HttpError';
  }
}

function bodyMessage(body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) return String((body as { error: unknown }).error);
  return `HTTP ${JSON.stringify(body).slice(0, 200)}`;
}
