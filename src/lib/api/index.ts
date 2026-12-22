/** Backend-mode entry point: one API client for the page, bound to the session token. */
import { createApiClient, type ApiClient } from './client';
import { config } from './config';
import { session } from './auth';

let client: ApiClient | null = null;

/** Null in demo mode. */
export function getApi(): ApiClient | null {
  const c = config();
  if (c.mode !== 'connected') return null;
  client ??= createApiClient({ baseUrl: c.apiUrl, getToken: session.getToken, onUnauthorized: () => session.clear('expired') });
  return client;
}

/** SSE sources in order: the Rust ingress (fan-out), then the API's own endpoint. */
export function eventBases(): string[] {
  const c = config();
  return [c.ingressUrl, c.apiUrl].filter((x, i, a) => !!x && a.indexOf(x) === i);
}

export { config, isConnected } from './config';
export { session } from './auth';
export { ApiError, friendlyMessage } from './errors';
