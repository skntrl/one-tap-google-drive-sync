import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestUrl, RequestUrlResponsePromise } from 'obsidian';
import {
  AuthCancelledError,
  AuthExpiredError,
  AuthSessionExpiredError,
  DeviceAuthService,
  DRIVE_FILE_SCOPE,
  getVerificationUrl,
} from '../src/auth/deviceAuth';
import { DriveClient } from '../src/drive/driveClient';
import { createObsidianHttpClient, DisallowedUrlError } from '../src/utils/network';
import { LocalStorageStore } from '../src/utils/storage';
import { MemoryKeyValueStorage } from './helpers/memoryEnv';

const mockedRequestUrl = vi.mocked(requestUrl);

function makeRes(status: number, jsonBody: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(jsonBody);
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    headers,
    text,
    json: jsonBody,
    arrayBuffer: bytes.buffer,
  };
}

function makeResPromise(
  status: number,
  jsonBody: unknown,
  headers: Record<string, string> = {}
): RequestUrlResponsePromise {
  const res = makeRes(status, jsonBody, headers);
  const p = Promise.resolve(res) as RequestUrlResponsePromise;
  p.arrayBuffer = Promise.resolve(res.arrayBuffer);
  p.json = Promise.resolve(res.json);
  p.text = Promise.resolve(res.text);
  return p;
}

describe('DeviceAuthService & requestUrl HTTP allowlist', () => {
  beforeEach(() => {
    mockedRequestUrl.mockReset();
  });

  it('blocks requests to disallowed hosts or non-HTTPS URLs', async () => {
    const http = createObsidianHttpClient();
    await expect(http.request({ url: 'https://evil.example.com/steal' })).rejects.toBeInstanceOf(
      DisallowedUrlError
    );
    await expect(http.request({ url: 'http://oauth2.googleapis.com/token' })).rejects.toBeInstanceOf(
      DisallowedUrlError
    );
    expect(mockedRequestUrl).not.toHaveBeenCalled();
  });

  it('requests a device code using strictly the drive.file scope and resolves verification URL fallback', async () => {
    const storage = new LocalStorageStore('vault-1', new MemoryKeyValueStorage());
    const auth = new DeviceAuthService(createObsidianHttpClient(), storage);
    auth.saveCredentials({ clientId: 'my-client-id', clientSecret: 'my-client-secret' });

    mockedRequestUrl.mockResolvedValueOnce(
      makeRes(200, {
        device_code: 'dev-code-123',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://www.google.com/device',
        expires_in: 1800,
        interval: 5,
      })
    );

    const res = await auth.requestDeviceCode();
    expect(res.user_code).toBe('ABCD-EFGH');
    expect(getVerificationUrl(res)).toBe('https://www.google.com/device');
    expect(getVerificationUrl({ verification_url: undefined, verification_uri: undefined })).toBe(
      'https://www.google.com/device'
    );

    const callArg = mockedRequestUrl.mock.calls[0][0] as { url: string; body: string };
    expect(callArg.url).toBe('https://oauth2.googleapis.com/device/code');
    const bodyParams = new URLSearchParams(callArg.body);
    expect(bodyParams.get('client_id')).toBe('my-client-id');
    expect(bodyParams.get('scope')).toBe(DRIVE_FILE_SCOPE);
    expect(bodyParams.get('scope')).not.toContain('drive.readonly');
    expect(bodyParams.get('scope')).not.toContain('drive.metadata');
  });

  it('polls /token across authorization_pending, slow_down (+5s interval), and success', async () => {
    let fakeNow = 1_000_000;
    const sleepDurations: number[] = [];

    const storage = new LocalStorageStore('vault-1', new MemoryKeyValueStorage());
    const auth = new DeviceAuthService(createObsidianHttpClient(), storage, () => fakeNow);
    auth.saveCredentials({ clientId: 'cid', clientSecret: 'csec' });

    mockedRequestUrl
      .mockResolvedValueOnce(makeRes(400, { error: 'authorization_pending' }))
      .mockResolvedValueOnce(makeRes(400, { error: 'slow_down' }))
      .mockResolvedValueOnce(makeRes(400, { error: 'authorization_pending' }))
      .mockResolvedValueOnce(
        makeRes(200, {
          access_token: 'access-xyz',
          refresh_token: 'refresh-xyz',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: DRIVE_FILE_SCOPE,
        })
      );

    const tokens = await auth.pollForToken(
      {
        device_code: 'dev-1',
        user_code: 'CODE-1',
        expires_in: 600,
        interval: 5,
      },
      undefined,
      {
        now: () => fakeNow,
        sleep: async (ms) => {
          sleepDurations.push(ms);
          fakeNow += ms;
        },
      }
    );

    expect(tokens.accessToken).toBe('access-xyz');
    expect(tokens.refreshToken).toBe('refresh-xyz');
    // 5s -> pending -> 5s -> slow_down -> 10s -> pending -> 10s -> success
    expect(sleepDurations).toEqual([5000, 5000, 10000, 10000]);
    expect(storage.getTokens()?.refreshToken).toBe('refresh-xyz');
  });

  it('handles access_denied, expired_token, and AbortSignal cancellation during polling', async () => {
    const storage = new LocalStorageStore('vault-1', new MemoryKeyValueStorage());
    const auth = new DeviceAuthService(createObsidianHttpClient(), storage);
    auth.saveCredentials({ clientId: 'cid', clientSecret: 'csec' });

    mockedRequestUrl.mockResolvedValueOnce(makeRes(403, { error: 'access_denied' }));
    await expect(
      auth.pollForToken(
        { device_code: 'd1', user_code: 'U1', expires_in: 60, interval: 1 },
        undefined,
        { sleep: async () => undefined }
      )
    ).rejects.toBeInstanceOf(AuthCancelledError);

    mockedRequestUrl.mockResolvedValueOnce(makeRes(400, { error: 'expired_token' }));
    await expect(
      auth.pollForToken(
        { device_code: 'd2', user_code: 'U2', expires_in: 60, interval: 1 },
        undefined,
        { sleep: async () => undefined }
      )
    ).rejects.toBeInstanceOf(AuthExpiredError);

    const ac = new AbortController();
    ac.abort();
    await expect(
      auth.pollForToken(
        { device_code: 'd3', user_code: 'U3', expires_in: 60, interval: 1 },
        undefined,
        { signal: ac.signal }
      )
    ).rejects.toBeInstanceOf(AuthCancelledError);
  });

  it('automatically refreshes expired token on 401 with single-flight mutex and retries Drive API call', async () => {
    const now = 5_000_000;
    const storage = new LocalStorageStore('vault-1', new MemoryKeyValueStorage());
    const http = createObsidianHttpClient();
    const auth = new DeviceAuthService(http, storage, () => now);
    auth.saveCredentials({ clientId: 'cid', clientSecret: 'csec' });
    storage.setTokens({
      accessToken: 'stale-token',
      refreshToken: 'valid-refresh-token',
      expiresAt: now + 3_600_000, // Not expired locally yet, but server rejects with 401
      tokenType: 'Bearer',
      scope: DRIVE_FILE_SCOPE,
    });

    const drive = new DriveClient(http, auth, { sleep: async () => undefined, random: () => 0 });

    let refreshCount = 0;
    mockedRequestUrl.mockImplementation((param) => {
      const req = typeof param === 'string' ? { url: param } : param;
      if (req.url === 'https://oauth2.googleapis.com/token') {
        refreshCount++;
        return makeResPromise(200, {
          access_token: 'fresh-token-123',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      if (req.url === 'https://www.googleapis.com/drive/v3/changes/startPageToken') {
        if (req.headers?.Authorization === 'Bearer stale-token') {
          return makeResPromise(401, { error: { message: 'Invalid Credentials' } });
        }
        if (req.headers?.Authorization === 'Bearer fresh-token-123') {
          return makeResPromise(200, { startPageToken: 'tok-99' });
        }
      }
      return makeResPromise(500, { error: { message: 'Unexpected call' } });
    });

    // Two concurrent Drive calls both hit 401 -> only ONE token refresh should occur!
    const [p1, p2] = await Promise.all([drive.getStartPageToken(), drive.getStartPageToken()]);
    expect(p1).toBe('tok-99');
    expect(p2).toBe('tok-99');
    expect(refreshCount).toBe(1);
    expect(storage.getTokens()?.accessToken).toBe('fresh-token-123');
    // Refresh token preserved even when Google omitted it in refresh payload
    expect(storage.getTokens()?.refreshToken).toBe('valid-refresh-token');
  });

  it('retries 429 and 503 with exponential backoff and clears tokens on invalid_grant', async () => {
    const now = 5_000_000;
    const storage = new LocalStorageStore('vault-1', new MemoryKeyValueStorage());
    const http = createObsidianHttpClient();
    const auth = new DeviceAuthService(http, storage, () => now);
    auth.saveCredentials({ clientId: 'cid', clientSecret: 'csec' });
    storage.setTokens({
      accessToken: 'good-token',
      refreshToken: 'refresh-tok',
      expiresAt: now + 3_600_000,
      tokenType: 'Bearer',
      scope: DRIVE_FILE_SCOPE,
    });

    const sleepCalls: number[] = [];
    const drive = new DriveClient(http, auth, {
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      random: () => 0,
    });

    mockedRequestUrl
      .mockResolvedValueOnce(makeRes(429, { error: { message: 'Rate limited' } }, { 'Retry-After': '2' }))
      .mockResolvedValueOnce(makeRes(503, { error: { message: 'Backend unavailable' } }))
      .mockResolvedValueOnce(makeRes(200, { startPageToken: 'ok-100' }));

    const tok = await drive.getStartPageToken();
    expect(tok).toBe('ok-100');
    expect(sleepCalls).toEqual([2000, 1000]);

    const stateBefore = storage.getSyncState('Linux');
    stateBefore.vaultFolderId = 'vf-1';
    stateBefore.startPageToken = 'sp-1';
    stateBefore.manifest['Note.md'] = { path: 'Note.md', fileId: 'f1', hash: 'h1', size: 10 };
    storage.setSyncState(stateBefore);

    // invalid_grant (e.g. 7-day Testing token expiry) clears tokens but preserves credentials & Drive mappings
    mockedRequestUrl.mockResolvedValueOnce(makeRes(400, { error: 'invalid_grant' }));
    await expect(auth.refreshAccessToken()).rejects.toBeInstanceOf(AuthSessionExpiredError);
    expect(storage.getTokens()).toBeNull();
    expect(storage.getCredentials()).toEqual({ clientId: 'cid', clientSecret: 'csec' });
    expect(storage.getSyncState().manifest['Note.md']?.fileId).toBe('f1');
    expect(storage.getSyncState().startPageToken).toBe('sp-1');
  });
});
