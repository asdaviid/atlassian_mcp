export type RateLimitMetadata = {
  retryAfterSeconds?: number;
  rateLimitReason?: string;
  rateLimitLimit?: string;
  rateLimitRemaining?: string;
  rateLimitReset?: string;
  rateLimitNearLimit?: boolean;
};

export class AtlassianError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    message: string,
    public readonly rateLimit?: RateLimitMetadata,
  ) {
    super(message);
    this.name = 'AtlassianError';
  }
}

type QueryValue =
  | string
  | number
  | boolean
  | readonly (string | number | boolean)[]
  | null
  | undefined;

export type FetchOptions = {
  query?: Record<string, QueryValue>;
};

export type AtlassianConfig = {
  baseUrl: string;
  email: string;
  token: string;
};

export type RetryOptions = {
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing env var: ${name}`);
  }

  return value;
}

function normalizeSiteUrl(site: string): string {
  const input = /^https?:\/\//i.test(site)
    ? site
    : `https://${site.replace(/^\/+/, '')}`;
  const url = new URL(input);

  if (url.protocol !== 'https:') {
    throw new Error('ATLASSIAN_SITE must use https.');
  }

  if (!url.hostname) {
    throw new Error('ATLASSIAN_SITE must be a host like yourcompany.atlassian.net');
  }

  if (url.username || url.password) {
    throw new Error('ATLASSIAN_SITE must not include credentials.');
  }

  return url.origin;
}

export function readAtlassianConfig(
  env: NodeJS.ProcessEnv = process.env,
): AtlassianConfig {
  return {
    baseUrl: normalizeSiteUrl(requiredEnv(env, 'ATLASSIAN_SITE')),
    email: requiredEnv(env, 'ATLASSIAN_EMAIL'),
    token: requiredEnv(env, 'ATLASSIAN_API_TOKEN'),
  };
}

export class AtlassianClient {
  private readonly authorization: string;
  private readonly maxRetryDelayMs: number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: AtlassianConfig,
    retryOptions: RetryOptions = {},
  ) {
    this.authorization = `Basic ${Buffer.from(
      `${config.email}:${config.token}`,
    ).toString('base64')}`;
    this.maxRetryDelayMs =
      retryOptions.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.random = retryOptions.random ?? Math.random;
    this.sleep = retryOptions.sleep ?? defaultSleep;
  }

  siteUrl(): string {
    return this.config.baseUrl;
  }

  jira<T>(path: string, opts?: FetchOptions): Promise<T> {
    return this.request<T>(`/rest/api/3${path}`, opts);
  }

  confluenceV1<T>(path: string, opts?: FetchOptions): Promise<T> {
    return this.request<T>(`/wiki/rest/api${path}`, opts);
  }

  confluenceV2<T>(path: string, opts?: FetchOptions): Promise<T> {
    return this.request<T>(`/wiki/api/v2${path}`, opts);
  }

  private async request<T>(
    pathOrUrl: string,
    opts: FetchOptions = {},
  ): Promise<T> {
    const url = new URL(pathOrUrl, this.config.baseUrl);
    if (url.origin !== this.config.baseUrl) {
      throw new Error('Atlassian requests must stay on the configured site.');
    }

    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value === undefined || value === null) continue;

      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }

    let res = await this.fetchJson(url);
    if (this.shouldRetry(res)) {
      const retryDelayMs = this.retryDelayMs(res);
      if (retryDelayMs !== null) {
        await this.sleep(retryDelayMs);
        res = await this.fetchJson(url);
      }
    }

    const text = await res.text();
    if (!res.ok) {
      throw this.createError(url, res, text);
    }

    return (text ? JSON.parse(text) : undefined) as T;
  }

  private fetchJson(url: URL): Promise<Response> {
    return fetch(url, {
      method: 'GET',
      headers: {
        Authorization: this.authorization,
        Accept: 'application/json',
      },
    });
  }

  private shouldRetry(res: Response): boolean {
    return res.status === 429 || res.status === 503;
  }

  private retryDelayMs(res: Response): number | null {
    const retryAfter = parseRetryAfter(res.headers.get('Retry-After'));
    if (retryAfter === null) return null;

    const cappedDelay = Math.min(retryAfter * 1000, this.maxRetryDelayMs);
    const jitter = 0.9 + this.random() * 0.2;
    return Math.min(Math.round(cappedDelay * jitter), this.maxRetryDelayMs);
  }

  private createError(
    url: URL,
    res: Response,
    body: string,
  ): AtlassianError {
    return new AtlassianError(
      res.status,
      body,
      `Atlassian GET ${url.pathname} -> ${res.status} ${res.statusText}`,
      rateLimitMetadata(res.headers),
    );
  }
}

export function createAtlassianClient(
  env: NodeJS.ProcessEnv = process.env,
): AtlassianClient {
  return new AtlassianClient(readAtlassianConfig(env));
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;

  const dateMs = Date.parse(value);
  if (Number.isNaN(dateMs)) return null;

  return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
}

function rateLimitMetadata(headers: Headers): RateLimitMetadata | undefined {
  const metadata: RateLimitMetadata = {};
  const retryAfterSeconds = parseRetryAfter(headers.get('Retry-After'));
  if (retryAfterSeconds !== null) {
    metadata.retryAfterSeconds = retryAfterSeconds;
  }

  const rateLimitReason = headers.get('RateLimit-Reason');
  if (rateLimitReason !== null) metadata.rateLimitReason = rateLimitReason;

  const rateLimitLimit = headers.get('X-RateLimit-Limit');
  if (rateLimitLimit !== null) metadata.rateLimitLimit = rateLimitLimit;

  const rateLimitRemaining = headers.get('X-RateLimit-Remaining');
  if (rateLimitRemaining !== null) {
    metadata.rateLimitRemaining = rateLimitRemaining;
  }

  const rateLimitReset = headers.get('X-RateLimit-Reset');
  if (rateLimitReset !== null) metadata.rateLimitReset = rateLimitReset;

  const nearLimit = headers.get('X-RateLimit-NearLimit');
  if (nearLimit !== null) {
    metadata.rateLimitNearLimit = nearLimit.toLowerCase() === 'true';
  }

  return Object.keys(metadata).length > 0 ? metadata : undefined;
}
