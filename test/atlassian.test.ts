import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  AtlassianClient,
  AtlassianError,
  createAtlassianClient,
  readAtlassianConfig,
} from '../src/atlassian.js';

test('client normalizes site env and sends authenticated JSON requests', async (t) => {
  mockFetch(t, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://example.atlassian.net');
    assert.equal(url.pathname, '/rest/api/3/search/jql');
    assert.equal(url.searchParams.get('jql'), 'project = ENG');
    assert.equal(url.searchParams.get('maxResults'), '2');
    assert.equal(init?.method, 'GET');
    assert.equal(headers.get('Accept'), 'application/json');
    assert.equal(headers.get('Content-Type'), null);
    assert.equal(
      headers.get('Authorization'),
      `Basic ${Buffer.from('bot@example.com:secret').toString('base64')}`,
    );
    return new Response(JSON.stringify({ issues: [] }), { status: 200 });
  });

  const client = createAtlassianClient({
    ATLASSIAN_SITE: 'https://example.atlassian.net/wiki',
    ATLASSIAN_EMAIL: 'bot@example.com',
    ATLASSIAN_API_TOKEN: 'secret',
  });

  const result = await client.jira<{ issues: unknown[] }>('/search/jql', {
    query: { jql: 'project = ENG', maxResults: 2 },
  });

  assert.deepEqual(result, { issues: [] });
});

test('client rejects non-HTTPS or credentialed Atlassian site URLs', () => {
  assert.throws(
    () =>
      readAtlassianConfig({
        ATLASSIAN_SITE: 'http://example.atlassian.net',
        ATLASSIAN_EMAIL: 'bot@example.com',
        ATLASSIAN_API_TOKEN: 'secret',
      }),
    /must use https/,
  );

  assert.throws(
    () =>
      readAtlassianConfig({
        ATLASSIAN_SITE: 'https://user:pass@example.atlassian.net',
        ATLASSIAN_EMAIL: 'bot@example.com',
        ATLASSIAN_API_TOKEN: 'secret',
      }),
    /must not include credentials/,
  );
});

test('client raises AtlassianError with response body on API failure', async (t) => {
  mockFetch(t, async () =>
    new Response('no permission', { status: 403, statusText: 'Forbidden' }),
  );

  const client = createAtlassianClient({
    ATLASSIAN_SITE: 'example.atlassian.net',
    ATLASSIAN_EMAIL: 'bot@example.com',
    ATLASSIAN_API_TOKEN: 'secret',
  });

  await assert.rejects(
    () => client.confluenceV2('/pages/123'),
    (error) =>
      error instanceof AtlassianError &&
      error.status === 403 &&
      error.body === 'no permission',
  );
});

test('client retries once after 429 with Retry-After', async (t) => {
  const sleeps: number[] = [];
  let calls = 0;
  mockFetch(t, async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('slow down', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Retry-After': '1' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const client = testClient(sleeps);
  const result = await client.jira<{ ok: boolean }>('/myself');

  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000]);
});

test('client retries once after 503 with Retry-After', async (t) => {
  const sleeps: number[] = [];
  let calls = 0;
  mockFetch(t, async () => {
    calls += 1;
    return calls === 1
      ? new Response('temporary outage', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Retry-After': '2' },
        })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const client = testClient(sleeps);
  const result = await client.confluenceV2<{ ok: boolean }>('/pages/123');

  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
});

test('client does not retry 429 without Retry-After', async (t) => {
  let calls = 0;
  mockFetch(t, async () => {
    calls += 1;
    return new Response('slow down', {
      status: 429,
      statusText: 'Too Many Requests',
    });
  });

  await assert.rejects(() => testClient([]).jira('/myself'), AtlassianError);
  assert.equal(calls, 1);
});

test('client caps Retry-After sleeps at 30 seconds', async (t) => {
  const sleeps: number[] = [];
  let calls = 0;
  mockFetch(t, async () => {
    calls += 1;
    return calls === 1
      ? new Response('slow down', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '120' },
        })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  await testClient(sleeps).jira('/myself');

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [30_000]);
});

test('client exposes rate-limit metadata when retry still fails', async (t) => {
  mockFetch(t, async () =>
    new Response('quota exhausted', {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'Retry-After': '2',
        'RateLimit-Reason': 'jira-burst-based',
        'X-RateLimit-Limit': '100',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': '2026-01-01T01:01:01Z',
        'X-RateLimit-NearLimit': 'true',
      },
    }),
  );

  await assert.rejects(
    () => testClient([]).jira('/myself'),
    (error) =>
      error instanceof AtlassianError &&
      error.status === 429 &&
      error.body === 'quota exhausted' &&
      error.rateLimit?.retryAfterSeconds === 2 &&
      error.rateLimit.rateLimitReason === 'jira-burst-based' &&
      error.rateLimit.rateLimitLimit === '100' &&
      error.rateLimit.rateLimitRemaining === '0' &&
      error.rateLimit.rateLimitReset === '2026-01-01T01:01:01Z' &&
      error.rateLimit.rateLimitNearLimit === true,
  );
});

function mockFetch(t: TestContext, implementation: typeof fetch): void {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = implementation;
}

function testClient(sleeps: number[]): AtlassianClient {
  return new AtlassianClient(
    {
      baseUrl: 'https://example.atlassian.net',
      email: 'bot@example.com',
      token: 'secret',
    },
    {
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
}
