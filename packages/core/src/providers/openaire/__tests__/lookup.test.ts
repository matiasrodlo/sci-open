import { describe, it, expect, vi, beforeEach } from 'vitest';

const { get, getPooledClient } = vi.hoisted(() => {
  const get = vi.fn();
  return { get, getPooledClient: vi.fn((_baseUrl: string) => ({ get })) };
});
// The pooled client is half of what is under test: its
// `validateStatus: status < 500` means a 404 and a 429 both *resolve*, so the
// status is read from the response rather than caught. Every response below is
// resolved, exactly as the real factory delivers them.
vi.mock('../../../lib/http-client-factory', () => ({ getPooledClient }));

import { fetchPage, lookup } from '../index';

const options = { timeoutMs: 1000 };
const ID = 'doi_dedup___::e102f905c7609789b70634cf0ecde7cd';

const record = (id: string) => ({
  id,
  mainTitle: 'A study of things',
  publicationDate: '2022-01-01'
});

beforeEach(() => {
  get.mockReset();
});

describe('lookup', () => {
  it('asks for the product by path, with the id encoded', async () => {
    // `::` is in every OpenAIRE id. Encoded or not, the Graph API answers the
    // same record — checked live on 2026-09-25 — so it is encoded, as a path
    // segment should be.
    get.mockResolvedValue({ status: 200, data: record(ID) });

    await lookup(ID, options);

    expect(get.mock.calls[0]![0]).toBe(`/research-products/${encodeURIComponent(ID)}`);
  });

  it('returns the record when its own id is the one asked for', async () => {
    get.mockResolvedValue({ status: 200, data: record(ID) });

    expect((await lookup(ID, options))?.id).toBe(`openaire:${ID}`);
  });

  it('rejects a different record, whichever route returned it', async () => {
    get.mockResolvedValue({ status: 200, data: record('doi_dedup___::other') });

    expect(await lookup(ID, options)).toBeNull();
  });

  it('answers null for an id nobody has, which the Graph API answers with a 404', async () => {
    get.mockResolvedValue({
      status: 404,
      data: { message: `Research product with id: ${ID} not found`, error: 'Not Found', code: 404 }
    });

    expect(await lookup(ID, options)).toBeNull();
  });

  it('fails rather than answering null when OpenAIRE refuses the request', async () => {
    // A 429 is not "no such paper", and reporting it as one would turn a rate
    // limit into a 404 on the details page.
    get.mockResolvedValue({ status: 429, data: {} });

    await expect(lookup(ID, options)).rejects.toThrow('HTTP 429');
  });
});

describe('fetchPage', () => {
  it('asks version 3 by its own path', async () => {
    // Version 1 was shut down, and answers every path with HTTP 405.
    get.mockResolvedValue({ status: 200, data: { header: { numFound: 0 }, results: [] } });

    await fetchPage({ type: 'publication', search: 'x' }, { ...options, pageSize: 10, offset: 0 });

    expect(getPooledClient).toHaveBeenLastCalledWith('https://api.openaire.eu/graph/v3');
    expect(get.mock.calls[0]![0]).toBe('/research-products');
  });
});

describe('a refused search', () => {
  it('says what OpenAIRE objected to, not only the status', async () => {
    const message = 'Too many logical operators found. Max allowed is 4, found: 8. Input: (((a) OR (b)))';
    get.mockResolvedValue({ status: 400, data: { message, error: 'Bad Request', code: 400 } });

    const refused = fetchPage({ search: '(((a) OR (b)))', type: 'publication' }, { pageSize: 1, offset: 0, timeoutMs: 1000 });

    await expect(refused).rejects.toThrow(`HTTP 400: ${message}`);
    await expect(refused).rejects.toMatchObject({ status: 400 });
  });

  it('gives the status alone when the body says nothing', async () => {
    get.mockResolvedValue({ status: 400, data: 'Bad Request' });

    await expect(fetchPage({ search: 'x', type: 'publication' }, { pageSize: 1, offset: 0, timeoutMs: 1000 }))
      .rejects.toThrow(/HTTP 400$/);
  });
});
