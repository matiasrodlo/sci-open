import { getPooledClient } from '../../lib/http-client-factory';
import type { SourceSort } from '@sci-open/shared';
import type { OpenAireParams } from './translate';

/** The only I/O in this provider. */

/**
 * The Graph API, not the legacy `/search/publications` endpoint. Version 3:
 * by 2026-12-25 version 1 was gone, answering every request with HTTP 405 "No
 * static resource v1/researchProducts", and OpenAIRE's own description of
 * version 2 calls it deprecated and due for removal. 2 and 3 answered the same
 * papers in the same order that day; what differs is in `translate.ts`.
 *
 * Both answer from the same graph, and the legacy one was too heavy to read at
 * the orchestrator's depth inside its budget. Measured 2026-09-25 on
 * `zebrafish fin regeneration`, open access only, six pages of 100:
 *
 * - legacy: 8.6–11.7 MB a page, ~77 KB a record, served uncompressed whatever
 *   the request asks for. Two thirds of each record is `children` and `rels` —
 *   every duplicate instance and every linked project and dataset — which
 *   nothing here reads. The first page took 7.9 s and the five after it up to
 *   29 s more, 37 s in all, against a fan-out budget of 20 s. Two of five
 *   searches that session got OpenAIRE's answer inside the budget; the rest
 *   reported it as not answering, and a search missing a provider is not
 *   cached, so the next one paid the same read again.
 * - Graph: ~0.6 MB a page, ~5.5 KB a record. All six pages in 2.3 s.
 *
 * Same 606 matches from each, and the same 600 ids in the read, so a paper id
 * handed out by either — `openaire:doi_dedup___::…` — names the same record.
 */
const DEFAULT_BASE_URL = 'https://api.openaire.eu/graph/v3';

export class OpenAireUnavailableError extends Error {
  /** The HTTP status, when the failure was one. The fan-out reads it to tell a refused query from a failed one. */
  readonly status: number | undefined;

  constructor(detail: string, status?: number) {
    super(`OpenAIRE returned no search response: ${detail}`);
    this.name = 'OpenAireUnavailableError';
    this.status = status;
  }
}

export type FetchOptions = {
  baseUrl?: string;
  pageSize: number;
  offset: number;
  /** `date` or `citations`; anything else reads by relevance. */
  sort?: SourceSort;
  /** The clock `date` bounds the read by. */
  now?: () => Date;
  timeoutMs: number;
  signal?: AbortSignal;
  userAgent?: string;
};

export type OpenAirePayload = {
  header?: { numFound?: unknown };
  results?: unknown;
};

/**
 * A failed request as its status and, when the body says, why. A refused
 * search answers `{"message": "Too many logical operators found. …"}`, which
 * the status alone hid: the fan-out reported OpenAIRE "error" and nothing said
 * what it had objected to.
 */
function failure(status: number, body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim()
    ? `HTTP ${status}: ${message.trim().slice(0, 200)}`
    : `HTTP ${status}`;
}

function requestConfig(options: Omit<FetchOptions, 'pageSize' | 'offset'>) {
  const { timeoutMs, signal, userAgent } = options;
  return {
    timeout: timeoutMs,
    headers: { Accept: 'application/json', ...(userAgent ? { 'User-Agent': userAgent } : {}) },
    ...(signal ? { signal } : {})
  };
}

/**
 * The order to read in, as the Graph API takes it. Newest first needs an end
 * date: records dated 9999-01-01 lead it otherwise, so a read with no end of
 * its own ends with next year, which is as far ahead as any journal dates an
 * issue.
 */
function orderOf(params: OpenAireParams, sort: SourceSort | undefined, now: () => Date): Record<string, string> {
  if (sort === 'citations') return { sortBy: 'citationCount DESC' };
  if (sort !== 'date') return {};
  return {
    sortBy: 'publicationDate DESC',
    ...(params.toPublicationDate ? {} : { toPublicationDate: `${now().getUTCFullYear() + 1}-12-31` })
  };
}

export async function fetchPage(
  params: OpenAireParams,
  options: FetchOptions
): Promise<OpenAirePayload> {
  const { baseUrl = DEFAULT_BASE_URL, pageSize, offset, sort, now = () => new Date() } = options;

  const client = getPooledClient(baseUrl);

  const response = await client.get<OpenAirePayload>('/research-products', {
    params: {
      ...params,
      ...orderOf(params, sort, now),
      pageSize,
      // Pages are 1-based, so an offset lands exactly on page boundaries.
      page: Math.floor(Math.max(offset, 0) / Math.max(pageSize, 1)) + 1
    },
    ...requestConfig(options)
  });

  if (response.status >= 400) {
    throw new OpenAireUnavailableError(failure(response.status, response.data), response.status);
  }

  const payload = response.data ?? {};

  // A 200 is not on its own an answer: a search that matched nothing still
  // carries a header with `numFound: 0` and an empty `results`.
  if (!payload.header) {
    throw new OpenAireUnavailableError(`body carried no response header (HTTP ${response.status})`);
  }

  return payload;
}

/**
 * One research product by its OpenAIRE id, or `null` when OpenAIRE has none.
 *
 * A path parameter, where the legacy endpoint needed `openairePublicationID`.
 * An unknown id answers HTTP 404 with an error body, which the pooled client
 * resolves rather than throws — so it is read from the status here.
 */
export async function fetchProduct(
  id: string,
  options: Omit<FetchOptions, 'pageSize' | 'offset'>
): Promise<unknown | null> {
  const { baseUrl = DEFAULT_BASE_URL } = options;

  const client = getPooledClient(baseUrl);

  const response = await client.get<unknown>(
    `/research-products/${encodeURIComponent(id)}`,
    requestConfig(options)
  );

  if (response.status === 404) return null;
  if (response.status >= 400) {
    throw new OpenAireUnavailableError(failure(response.status, response.data), response.status);
  }

  return response.data ?? null;
}
