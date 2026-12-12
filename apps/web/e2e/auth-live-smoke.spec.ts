import { expect, test, type Page } from '@playwright/test';

const liveAuthBackendUrl =
  process.env['LIVE_AUTH_BACKEND_URL']?.trim().replace(/\/+$/, '') || '';
const liveAuthEmail = process.env['LIVE_AUTH_EMAIL']?.trim() || '';
const liveAuthPassword = process.env['LIVE_AUTH_PASSWORD']?.trim() || '';
const liveAuthReady =
  Boolean(process.env['PLAYWRIGHT_TEST_BASE_URL']?.trim()) &&
  Boolean(liveAuthBackendUrl) &&
  Boolean(liveAuthEmail) &&
  Boolean(liveAuthPassword);

const liveAuthSkipReason =
  'Live auth smoke requires PLAYWRIGHT_TEST_BASE_URL, ' +
  'LIVE_AUTH_BACKEND_URL, LIVE_AUTH_EMAIL, and LIVE_AUTH_PASSWORD.';

// A Supabase user access token carries role/aud "authenticated"; the anon
// publishable key is also a JWT (role "anon") and must never be picked up
// from storage or cookies by mistake.
const isAuthenticatedJwt = (token: string): boolean => {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
    ) as { aud?: unknown; role?: unknown };
    return payload.role === 'authenticated' || payload.aud === 'authenticated';
  } catch {
    return false;
  }
};

// @supabase/ssr stores the session in chunked cookies
// (sb-<ref>-auth-token.0, .1, ...) whose joined value is
// "base64-" + base64url(JSON session). Reassemble before extracting.
const tokenFromCookies = (cookies: { name: string; value: string }[]): string | null => {
  const chunks = new Map<string, { index: number; value: string }[]>();
  for (const cookie of cookies) {
    const match = cookie.name.match(/^(sb-.+-auth-token)(?:\.(\d+))?$/);
    if (!match) continue;
    const list = chunks.get(match[1]!) ?? [];
    list.push({ index: match[2] ? Number(match[2]) : 0, value: cookie.value });
    chunks.set(match[1]!, list);
  }
  for (const list of chunks.values()) {
    const joined = list
      .sort((a, b) => a.index - b.index)
      .map((chunk) => decodeURIComponent(chunk.value))
      .join('');
    const encoded = joined.startsWith('base64-') ? joined.slice('base64-'.length) : joined;
    const candidates = [joined];
    try {
      candidates.push(
        Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
      );
    } catch {
      // fall through with the raw value only
    }
    for (const candidate of candidates) {
      const match = candidate.match(/"access_token"\s*:\s*"([^"]+)"/);
      if (match?.[1] && isAuthenticatedJwt(match[1])) return match[1];
      if (isAuthenticatedJwt(candidate.trim())) return candidate.trim();
    }
  }
  return null;
};

const readBrowserAccessToken = async (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const extractAccessToken = (raw: string | null): string | null => {
      if (!raw) return null;

      const trimmed = raw.trim();
      const isUserJwt = (token: string): boolean => {
        const parts = token.split('.');
        if (parts.length !== 3) return false;
        try {
          const payload = JSON.parse(
            atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/')),
          ) as { aud?: unknown; role?: unknown };
          return payload.role === 'authenticated' || payload.aud === 'authenticated';
        } catch {
          return false;
        }
      };
      if (isUserJwt(trimmed)) {
        return trimmed;
      }

      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'string' && isUserJwt(parsed)) {
          return parsed;
        }

        const candidateQueue: unknown[] = [parsed];
        while (candidateQueue.length > 0) {
          const current = candidateQueue.pop();
          if (!current || typeof current !== 'object') continue;

          const currentRecord = current as Record<string, unknown>;
          const directToken = currentRecord['access_token'];
          if (typeof directToken === 'string' && isUserJwt(directToken.trim())) {
            return directToken.trim();
          }

          const session = currentRecord['session'];
          if (session && typeof session === 'object') candidateQueue.push(session);

          const currentSession = currentRecord['currentSession'];
          if (currentSession && typeof currentSession === 'object') {
            candidateQueue.push(currentSession);
          }

          const nestedData = currentRecord['data'];
          if (nestedData && typeof nestedData === 'object') {
            candidateQueue.push(nestedData);
          }
        }
      } catch {
        const match = trimmed.match(/"access_token"\s*:\s*"([^"]+)"/);
        if (match?.[1] && isUserJwt(match[1])) return match[1];
      }

      return null;
    };

    const storageBuckets = [window.localStorage, window.sessionStorage];
    for (const store of storageBuckets) {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (!key) continue;
        const token = extractAccessToken(store.getItem(key));
        if (token) return token;
      }
    }

    const cookieEntries = document.cookie.split(';');
    for (const entry of cookieEntries) {
      const separatorIndex = entry.indexOf('=');
      const rawValue = separatorIndex >= 0 ? entry.slice(separatorIndex + 1) : '';
      const decodedValue = decodeURIComponent(rawValue.trim());
      const token = extractAccessToken(decodedValue);
      if (token) return token;
    }

    return null;
  });

test.describe('Live auth smoke', () => {
  test.skip(!liveAuthReady, liveAuthSkipReason);

  test('logs in with email/password and reaches the protected backend', async ({
    page,
    request,
  }) => {
    // Capture the Supabase password-grant response directly; session
    // storage layout (cookies vs web storage) is an implementation detail.
    let capturedToken: string | null = null;
    let tokenEndpointStatus: number | null = null;
    page.on('response', (res) => {
      if (!res.url().includes('/auth/v1/token')) return;
      tokenEndpointStatus = res.status();
      void res
        .json()
        .then((body: { access_token?: unknown }) => {
          if (typeof body.access_token === 'string' && isAuthenticatedJwt(body.access_token)) {
            capturedToken = body.access_token;
          }
        })
        .catch(() => undefined);
    });

    await page.goto('/login?redirect=/chat');

    await expect(page.getByLabel(/email/i)).toBeVisible();
    await page.getByLabel(/email/i).fill(liveAuthEmail);
    await page.getByLabel(/^password$/i).fill(liveAuthPassword);
    await page.getByRole('button', { name: /sign in/i }).click();

    await expect(page).toHaveURL(/\/chat(?:[?#].*)?$/, { timeout: 90_000 });
    // The token-response listener resolves asynchronously; wait for it
    // before deciding which credential to send to the backend.
    await expect
      .poll(() => capturedToken, { timeout: 30_000 })
      .not.toBeNull()
      .catch(() => undefined);

    const accessToken = await readBrowserAccessToken(page);
    // Session may live in an httpOnly cookie instead of web storage; in
    // that case replay the browser context cookies to the backend.
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const cookieToken = tokenFromCookies(cookies);
    const bearerToken = capturedToken || accessToken || cookieToken;
    if (!bearerToken && !cookieHeader) {
      throw new Error('Expected a Supabase session token in browser storage or cookies');
    }

    const response = await request.get(`${liveAuthBackendUrl}/api/v1/auth/me`, {
      headers: bearerToken
        ? { Authorization: `Bearer ${bearerToken}` }
        : { Cookie: cookieHeader },
    });

    if (response.status() !== 200) {
      // Diagnostics only: names/booleans/status, never token values.
      console.warn(
        'live-auth diagnostics',
        JSON.stringify({
          backendHost: new URL(liveAuthBackendUrl).host,
          cookieNames: cookies.map((c) => c.name),
          storageTokenFound: Boolean(accessToken),
          cookieTokenFound: Boolean(cookieToken),
          capturedTokenFound: Boolean(capturedToken),
          tokenEndpointStatus,
          status: response.status(),
          body: (await response.text()).slice(0, 300),
        }),
      );
    }
    expect(response.status()).toBe(200);

    const body = (await response.json()) as {
      success?: boolean;
      data?: { email?: string; id?: string };
    };

    expect(body.success).toBe(true);
    expect(body.data?.email).toBe(liveAuthEmail);
    expect(body.data?.id).toBeTruthy();
  });
});
