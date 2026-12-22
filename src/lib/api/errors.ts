/** RFC 7807 problem+json errors from the API, turned into messages people can act on. */

export interface FieldError { loc?: (string | number)[]; msg?: string; message?: string; [k: string]: unknown }
export interface Problem { status: number; title: string; detail?: string; type?: string; instance?: string; requestId?: string; errors?: FieldError[] }

export class ApiError extends Error implements Problem {
  status: number; title: string; detail?: string; type?: string; instance?: string; requestId?: string; errors?: FieldError[];
  retryAfter?: number;
  constructor(p: Problem & { retryAfter?: number }) {
    super(p.detail || p.title || `HTTP ${p.status}`);
    this.name = 'ApiError';
    this.status = p.status; this.title = p.title; this.detail = p.detail; this.type = p.type;
    this.instance = p.instance; this.requestId = p.requestId; this.errors = p.errors; this.retryAfter = p.retryAfter;
  }
}

export function parseProblem(body: unknown, status: number): Problem {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    status: typeof b.status === 'number' ? b.status : status,
    title: str(b.title) ?? `HTTP ${status}`,
    detail: str(b.detail) ?? (typeof body === 'string' && body ? body.slice(0, 300) : undefined),
    type: str(b.type), instance: str(b.instance),
    requestId: str(b.request_id) ?? str(b.requestId),
    errors: Array.isArray(b.errors) ? (b.errors as FieldError[]) : undefined,
  };
}

function fieldLines(errors: FieldError[] = []): string[] {
  return errors.slice(0, 5).map((e) => {
    const msg = e.message ?? e.msg ?? JSON.stringify(e);
    const loc = (e.loc ?? []).filter((x) => x !== 'body').join('.');
    return loc ? `${loc}: ${msg}` : msg;
  });
}

/** A short message for toasts and inline errors. */
export function friendlyMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const ref = err.requestId ? ` (ref ${err.requestId.slice(0, 8)})` : '';
  switch (err.status) {
    case 0: return 'Could not reach the server. Check your connection or the API URL in Connection settings.';
    case 401: return 'Your session has ended. Please sign in again.';
    case 403: return 'You do not have permission to do that. Ask an admin for a role with access.';
    case 404: return err.detail ?? 'Not found. It may have been deleted.';
    case 409: return err.detail ?? 'That conflicts with the current state. Refresh and try again.';
    case 413: return 'That request is too large.';
    case 422: case 400: {
      const lines = fieldLines(err.errors);
      return [err.detail ?? 'Some fields are not valid.', ...lines].join(' ');
    }
    case 429: return `Too many requests. Please wait${err.retryAfter ? ` ${err.retryAfter} s` : ' a moment'} and try again.`;
    case 502: case 503: case 504: return `The service is unavailable right now. Please try again shortly.${ref}`;
    default: return err.status >= 500 ? `Something went wrong on the server.${ref}` : (err.detail ?? err.title);
  }
}
