import { requestUrl } from 'obsidian';
import { HttpClient, HttpRequest, HttpResponse } from '../types';

export const ALLOWED_GOOGLE_HOSTS = new Set([
  'oauth2.googleapis.com',
  'www.googleapis.com',
]);

export class DisallowedUrlError extends Error {
  constructor(url: string) {
    super(`Blocked request to disallowed host: ${url}`);
    this.name = 'DisallowedUrlError';
  }
}

export class OfflineError extends Error {
  constructor(message = 'Network connection unavailable.') {
    super(message);
    this.name = 'OfflineError';
  }
}

export function assertAllowedGoogleUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DisallowedUrlError(rawUrl);
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_GOOGLE_HOSTS.has(parsed.hostname)) {
    throw new DisallowedUrlError(rawUrl);
  }
  return parsed;
}

export function redactSecrets(input: string, secrets: string[] = []): string {
  let out = input
    .replace(/(access_token|refresh_token|client_secret|Bearer)\s*[:=]\s*["']?[^\s"'&,}]+/gi, '$1=[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[REDACTED_TOKEN]');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) {
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

function safeParseJson(text: string): unknown {
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createObsidianHttpClient(): HttpClient {
  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      assertAllowedGoogleUrl(req.url);

      try {
        const res = await requestUrl({
          url: req.url,
          method: req.method ?? 'GET',
          headers: req.headers,
          body: req.body,
          contentType: req.contentType,
          throw: false,
        });

        let text = '';
        try {
          text = res.text ?? '';
        } catch {
          text = '';
        }

        let json: unknown = null;
        try {
          json = res.json;
        } catch {
          json = safeParseJson(text);
        }

        return {
          status: res.status,
          headers: normalizeHeaders(res.headers),
          text,
          json,
          arrayBuffer: res.arrayBuffer,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof DisallowedUrlError) {
          throw err;
        }
        throw new OfflineError(`Network request failed: ${redactSecrets(msg)}`);
      }
    },
  };
}
