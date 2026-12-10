// TONE3000 OAuth (PKCE, same-tab redirect flow) and authenticated API client.

import { T3K_API } from './config';
import type { EmbeddedUser, Tone, Model, PaginatedResponse } from './types';

export interface T3KTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix ms
}

export type OAuthCallbackResult =
  | { ok: true; tokens: T3KTokens; toneId?: string; canceled?: boolean }
  | { ok: false; error: string };

export interface OAuthOptions {
  prompt?: 'select_tone'; // omit for plain login
  gears?: string; // underscore-separated, e.g. 'amp_pedal'
  format?: 'nam' | 'ir';
  architecture?: number;
  menubar?: boolean;
  preview?: boolean; // audition players in the select flow
}

// PKCE

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

const randomBase64url = (bytes: number) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

const sha256Base64url = async (input: string) =>
  base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));

async function tokenRequest(body: Record<string, string>): Promise<T3KTokens> {
  const res = await fetch(`${T3K_API}/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { error?: string }).error ?? 'token_request_failed');
  }
  const data = await res.json();
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
}

// OAuth redirect (same tab)

const VERIFIER_KEY = 't3k_code_verifier';
const STATE_KEY = 't3k_state';
const RETURN_KEY = 't3k_oauth_return';

/**
 * Send this tab to TONE3000 login (or the tone browser). It comes back to
 * redirectUri with the result in the query; read it with consumeOAuthCallback.
 * `returnData` is kept in sessionStorage and handed back with the result.
 */
export async function startOAuthRedirect(
  publishableKey: string,
  redirectUri: string,
  options: OAuthOptions = {},
  returnData?: unknown,
): Promise<void> {
  const codeVerifier = randomBase64url(32);
  const state = randomBase64url(16);
  sessionStorage.setItem(VERIFIER_KEY, codeVerifier);
  sessionStorage.setItem(STATE_KEY, state);
  if (returnData === undefined) sessionStorage.removeItem(RETURN_KEY);
  else sessionStorage.setItem(RETURN_KEY, JSON.stringify(returnData));

  const url = new URL(`${T3K_API}/api/v1/oauth/authorize`);
  const params: Record<string, string> = {
    client_id: publishableKey,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: await sha256Base64url(codeVerifier),
    code_challenge_method: 'S256',
    state,
  };
  if (options.prompt) params.prompt = options.prompt;
  if (options.gears) params.gears = options.gears;
  if (options.format) params.format = options.format;
  if (options.architecture) params.architecture = String(options.architecture);
  if (options.menubar) params.menubar = 'true';
  if (options.preview) params.preview = 'true';
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  window.location.assign(url.toString());
}

/** True when this page load is TONE3000 redirecting back with an OAuth result. */
export function hasOAuthCallback(): boolean {
  const q = new URLSearchParams(window.location.search);
  return q.has('code') || (q.has('error') && q.has('state')) || q.has('canceled');
}

/**
 * If this page load is an OAuth return, strip the params from the URL, verify
 * state and exchange the code. Returns null when there is no callback.
 */
export async function consumeOAuthCallback(
  publishableKey: string,
  redirectUri: string,
): Promise<(OAuthCallbackResult & { returnData?: unknown }) | null> {
  if (!hasOAuthCallback()) return null;
  const q = new URLSearchParams(window.location.search);
  const code = q.get('code');
  const state = q.get('state');
  const error = q.get('error');
  const toneId = q.get('tone_id') ?? undefined;
  const canceled = q.get('canceled') === 'true';

  // Drop the one-time params so a reload doesn't replay them.
  for (const k of ['code', 'state', 'error', 'error_description', 'tone_id', 'canceled']) q.delete(k);
  const search = q.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`);

  const storedState = sessionStorage.getItem(STATE_KEY);
  const codeVerifier = sessionStorage.getItem(VERIFIER_KEY);
  const rawReturn = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  const returnData = rawReturn ? (JSON.parse(rawReturn) as unknown) : undefined;

  if (!storedState || state !== storedState) return { ok: false, error: 'state_mismatch', returnData };
  if (canceled && !code) return { ok: false, error: 'canceled', returnData };
  if (error) return { ok: false, error, returnData };
  if (!code || !codeVerifier) return { ok: false, error: 'missing_code', returnData };

  try {
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      client_id: publishableKey,
    });
    return { ok: true, tokens, toneId, ...(canceled ? { canceled: true } : {}), returnData };
  } catch (err) {
    return { ok: false, error: (err as Error).message, returnData };
  }
}

// API client

const STORAGE_KEY = 't3k_tokens';

/** Bearer-authenticated fetch with token refresh. Tokens persist in localStorage. */
export class T3KClient {
  private refreshing: Promise<T3KTokens> | null = null;

  constructor(private readonly publishableKey: string) {}

  setTokens(tokens: T3KTokens): void {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tokens));
  }

  getTokens(): T3KTokens | null {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as T3KTokens) : null;
  }

  clearTokens(): void {
    localStorage.removeItem(STORAGE_KEY);
  }

  isConnected(): boolean {
    return this.getTokens() !== null;
  }

  private async accessToken(): Promise<string> {
    const tokens = this.getTokens();
    if (!tokens) throw new Error('Not authenticated');
    if (Date.now() < tokens.expires_at - 60_000) return tokens.access_token;

    this.refreshing ??= tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: this.publishableKey,
    })
      .then((t) => {
        this.setTokens(t);
        return t;
      })
      .catch((err) => {
        this.clearTokens();
        throw err;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return (await this.refreshing).access_token;
  }

  async fetch(path: string, init?: RequestInit): Promise<Response> {
    const send = async () =>
      globalThis.fetch(`${T3K_API}${path}`, {
        ...init,
        headers: { ...init?.headers, Authorization: `Bearer ${await this.accessToken()}` },
      });
    const res = await send();
    if (res.status !== 401) return res;
    // Force a refresh and retry once.
    const stored = this.getTokens();
    if (!stored) return res;
    this.setTokens({ ...stored, expires_at: 0 });
    return send();
  }

  /** model_url is absolute; the API host is stripped so fetch() can add auth. */
  fetchFile(modelUrl: string): Promise<Response> {
    return this.fetch(modelUrl.replace(/^https?:\/\/[^/]+/, ''));
  }

  async getUser(): Promise<EmbeddedUser> {
    const res = await this.fetch('/api/v1/user');
    if (!res.ok) throw new Error(`getUser failed: ${res.status}`);
    return res.json();
  }

  async getTone(id: number | string): Promise<Tone> {
    const res = await this.fetch(`/api/v1/tones/${id}`);
    if (!res.ok) throw new Error(`getTone failed: ${res.status}`);
    return res.json();
  }

  /** A single model by id; its tone_id leads back to the tone and its sibling models. */
  async getModel(id: number | string): Promise<Model> {
    const res = await this.fetch(`/api/v1/models/${id}`);
    if (!res.ok) throw new Error(`getModel failed: ${res.status}`);
    return res.json();
  }

  // The pedal runs A2 only. IR files have no architecture and pass through the filter.
  async listModels(toneId: number | string): Promise<PaginatedResponse<Model>> {
    const qs = new URLSearchParams({ tone_id: String(toneId), architecture: '2' });
    const res = await this.fetch(`/api/v1/models?${qs}`);
    if (!res.ok) throw new Error(`listModels failed: ${res.status}`);
    return res.json();
  }
}
