import type { Query, QueryField, QueryNode } from '@sci-open/shared';
import { cannotSend, dropsForGood, flatStatesWhole, flatTerms, renderExpression, type Dialect } from '../render-query';

/**
 * Query -> OpenAIRE's request parameters.
 *
 * OpenAIRE's search is a set of parameters, and the date bounds are two of them
 * rather than clauses in a string. So `translate` returns a canonical
 * serialisation of those parameters rather than a query — which is exactly
 * what the caller needs it for. The orchestrator uses the returned string as
 * part of the provider cache key, and a key that left the year bounds out would
 * serve a 2022–2023 search from an unbounded one.
 *
 * These are the Graph API's names (`/graph/v3/research-products`), not the
 * legacy search endpoint's: `search` for `keywords`, `pid` for `doi`,
 * `accessRightLabel` for `OA`, `*PublicationDate` for `*DateAccepted`.
 * See `fetch.ts` for why the endpoint changed.
 */

export type OpenAireParams = {
  /**
   * Free text. Absent for a DOI lookup, which uses `pid` instead.
   *
   * Words separated by spaces are all required — `crispr cas9` and
   * `crispr AND cas9` both matched 66,318 on 2026-09-25 — which is the same
   * reading the legacy `keywords` parameter gave. The parameter does have a
   * syntax of its own, and an unbalanced `(` or `"` answers HTTP 400, but the
   * legacy one refused those too (HTTP 409), and it refused a bare slash as
   * well, which this one accepts.
   */
  search?: string;
  /**
   * A persistent identifier, matched exactly — here always a DOI.
   *
   * Not `search`, which would treat it as words and match every record that
   * mentions the prefix.
   *
   * Quoted, because version 3 reads `AND`, `OR`, `NOT` and parentheses here.
   * Measured on 2026-12-25, `10.1061/(asce)me.1943-5479.0001063` matched
   * nothing bare and its one record quoted — a miss, not an error, so nothing
   * would have said so.
   */
  pid?: string;
  /**
   * `research-products` also holds datasets, software and "other" results. The
   * legacy `/publications` endpoint held only these, so leaving this out would
   * widen what the provider returns rather than just where it asks.
   */
  type: 'publication';
  /**
   * The quotes are part of the value: OpenAIRE answers HTTP 400 to one with a
   * space and no quotes. Version 2 called this `bestOpenAccessRightLabel=OPEN`,
   * and both matched 56,196 for `zebrafish` on 2026-12-25.
   */
  accessRightLabel?: '"Open Access"';
  fromPublicationDate?: string;
  toPublicationDate?: string;
  /**
   * Refereed instances only. `normalize` calls a record published exactly when
   * its instance says `peerReviewed`, so this is the same test asked upstream.
   * Measured on `ai` with the open filter, 2026-09-25: 437,691 of 694,882.
   */
  isPeerReviewed?: 'true';
};

export type TranslateOptions = {
  /** OpenAIRE takes this as a request parameter, `accessRightLabel="Open Access"`. */
  openAccessOnly?: boolean;
};

/**
 * A term as the search takes it, or `''` for a wildcard, which it does not have.
 * Measured on 2026-09-30, `generation` 6,825,154 and `generat*` 3,793, `genome`
 * 1,339,519 and `genom*` 167,992, and `*generation` exactly what `generation`
 * finds — the `*` ignored.
 */
function sendable(term: string): string {
  return /[*?]/.test(term) ? '' : term.trim();
}

/**
 * A phrase as the bare words it has always been sent as (see `toParams`),
 * grouped when there are several so an `OR` beside it cannot split them.
 * Measured on 2026-10-01, `zebrafish OR (gene editing)` answered 141,933, the
 * union exactly (92,431 + 50,387 − 885). Parentheses and quotes are dropped
 * from the words, since an unbalanced one is an HTTP 400.
 */
function words(phrase: string): string {
  const text = phrase.replace(/[()"]/g, ' ').replace(/\s+/g, ' ').trim();
  return /\s/.test(text) ? `(${text})` : text;
}

/** What the search reads: the body text, which is every field it has. */
const BODY_TEXT: ReadonlySet<QueryField> = new Set<QueryField>(['topic', 'title', 'abstract']);

/**
 * The search's own syntax, for a query the flat form cannot state whole.
 *
 * One index and no fields, so a body-text clause is the search itself, and it
 * honours `AND`, `OR` and parentheses: measured on 2026-10-01,
 * `(crispr AND (mouse OR rat))` answered 12,012, the union exactly (11,205 with
 * mouse, 1,032 with rat, 225 with both). `OR` must be upper case:
 * `cancer or zebrafish` answered 3,070, neither the union nor the overlap.
 *
 * An author, a venue or a publisher has no field here, and searching the name
 * as words would ask for the papers that mention it — a narrower question — so
 * `unscoped` leaves those clauses out and `matchesQuery` applies them. No
 * `NOT`, which has not been measured here: left out, it only widens.
 *
 * `ALL=` has no field here either, since it reaches authors and venues as well
 * as the body text. Unlike those it cannot be left out — a miss on `all` is
 * `unknown` to `matchesQuery`, so everything the wider search brought back
 * would be kept — and `cannotSend` keeps OpenAIRE from being asked.
 */
const DIALECT: Dialect = {
  fields: field => (BODY_TEXT.has(field) ? ['search'] : []),
  scope: (_native, value) => value,
  term: sendable,
  phrase: words,
  years: () => undefined,
  doi: () => undefined,
  unscoped: () => undefined,
  supportsNot: false
};

/**
 * The flat form, as the search has always been sent it — with alternatives
 * joined as alternatives.
 *
 * They were joined with a space whatever the query's join, and a space is AND
 * here as it is to OpenAlex, so every OR search read only the overlap of its
 * sides from OpenAIRE. Measured on 2026-09-30: `cancer` 4,893,595, `zebrafish`
 * 92,429, `cancer zebrafish` 7,159, and `cancer OR zebrafish` 4,978,865 — the
 * union exactly.
 */
function flatSearch(query: Query): string {
  // A wildcard is not left out, since the flat form does not say whether it
  // was a topic term. See `flatTerms`.
  const terms = flatTerms(query, sendable);
  if (!terms) return '';
  const phrases = query.phrases.map(phrase => phrase.trim()).filter(Boolean);
  if (query.join === 'OR') return [...terms, ...phrases.map(words)].join(' OR ');
  return [...terms, ...phrases].join(' ');
}

/**
 * The most `AND`, `OR` and `NOT` a search may hold. One more is refused with
 * HTTP 400, "Too many logical operators found. Max allowed is 4", and the
 * provider reported failed. Measured on 2026-10-07: `a OR b OR c OR d OR e`
 * answered and a sixth term was refused; `(a OR b) AND (c OR d) AND (e OR f)`
 * was refused at 5. A space is not counted, and it is an AND: written with
 * spaces, that query answered 1,408, and `(crispr AND (mouse OR rat) AND
 * (liver OR kidney))` and the same with spaces both answered 815.
 */
const MAX_OPERATORS = 4;

function operators(search: string): number {
  return search.match(/\b(?:AND|OR|NOT)\b/g)?.length ?? 0;
}

/** The dialect with every required part joined by a space, which costs no operator. */
const TERSE: Dialect = { ...DIALECT, and: ' ' };

/**
 * The tree without its required part that costs the most operators, of those
 * `matchesQuery` applies to what comes back — or nothing when no such part
 * costs any. Leaving it out widens the search, and the filter narrows the
 * answer back (see `dropsForGood`). A topic part is never left out: nothing
 * that comes back without it would be removed.
 */
function withoutCostliestPart(node: QueryNode): QueryNode | undefined {
  if (node.kind !== 'and') return undefined;
  const cost = (child: QueryNode) => operators(renderExpression(child, TERSE) ?? '');
  const droppable = node.nodes.filter(child => !dropsForGood(child) && cost(child) > 0);
  if (droppable.length === 0) return undefined;
  const costliest = droppable.reduce((a, b) => (cost(b) > cost(a) ? b : a));
  const rest = node.nodes.filter(child => child !== costliest);
  return rest.length === 1 ? rest[0]! : { kind: 'and', nodes: rest };
}

/**
 * A search over the limit, brought within it: its ANDs as spaces, and then, as
 * far as that is not enough, its costliest filterable parts left out. Nothing
 * when what is left still is over, which reports OpenAIRE skipped, as unable
 * to express the query, rather than failed. Measured on 2026-10-07, the
 * benchmark's `TI=(… OR … OR … OR …) AND TS=(randomized OR randomised) AND
 * TS=(obesity OR obese OR overweight)` was refused at 8 operators, and lost
 * OpenAIRE from every search an agent built that way.
 */
function shortened(expression: QueryNode): string {
  let node: QueryNode | undefined = expression;
  while (node) {
    const search = renderExpression(node, TERSE) ?? '';
    if (operators(search) <= MAX_OPERATORS) return search;
    node = withoutCostliestPart(node);
  }
  return '';
}

/** A search as it is, when within the limit, or nothing. */
function withinLimit(search: string): string {
  return operators(search) <= MAX_OPERATORS ? search : '';
}

/**
 * The search for a parsed query, or nothing it can be sent as.
 *
 * Nothing when the query needs a part the search cannot state and
 * `matchesQuery` would not apply afterwards: an `ALL=` term, or an OR it
 * cannot send whole that holds a topic term (see `cannotSend`). Otherwise from
 * the flat form when that states the query whole, which keeps the common
 * search exactly as it was, and in the search's own syntax when it is nested.
 * Either way within `MAX_OPERATORS`; see `shortened`.
 */
function expressionSearch(query: Query, expression: QueryNode): string {
  if (cannotSend(expression, DIALECT)) return '';
  // The flat form joins required parts with spaces already, so only its
  // alternatives count; and those cannot be left out.
  if (flatStatesWhole(expression)) return withinLimit(flatSearch(query));
  const search = renderExpression(expression, DIALECT) ?? '';
  return operators(search) <= MAX_OPERATORS ? search : shortened(expression);
}

/**
 * The parameters themselves. `translate` is the string form of this.
 */
export function toParams(query: Query, options: TranslateOptions = {}): OpenAireParams {
  const { from, to } = query.years ?? {};

  const bounds = {
    type: 'publication' as const,
    ...(options.openAccessOnly ? { accessRightLabel: '"Open Access"' as const } : {}),
    ...(from !== undefined ? { fromPublicationDate: `${from}-01-01` } : {}),
    ...(to !== undefined ? { toPublicationDate: `${to}-12-31` } : {})
  };

  if (query.doi) return { pid: `"${query.doi.replace(/"/g, '')}"`, ...bounds };

  // Terms and phrases are sent as bare words, as they were to the legacy
  // endpoint. Quoting a phrase would be expressible here, but it would narrow
  // what this provider returns relative to what it returned before, and that
  // is a separate decision from which endpoint to ask.
  //
  // From the flat form when it states the query whole, which keeps the common
  // search exactly as it was. Anything nested loses its inner structure there —
  // `crispr AND (mouse OR rat)` reached OpenAIRE as `crispr`, and 11 of the 465
  // papers it returned mentioned either animal — so it is rendered instead.
  // See `expressionSearch`.
  const search = query.expression ? expressionSearch(query, query.expression) : withinLimit(flatSearch(query));

  // Published, and not the unknowns beside it, is the one narrowing OpenAIRE
  // can be asked for. A search for preprints never gets here: `normalize`
  // never produces one, so `plan` skips this provider for it.
  const stages = query.stages;
  const peerReviewed = !!stages?.length && stages.includes('published') && !stages.includes('unknown');

  return { search, ...bounds, ...(peerReviewed ? { isPeerReviewed: 'true' as const } : {}) };
}

export function translate(query: Query, options: TranslateOptions = {}): string {
  const params = toParams(query, options);
  // Nothing to search for is nothing to send, which the fan-out reports as a
  // skip — rather than the access and date filters alone, which read as a
  // query and are answered with nothing.
  if (!params.search && !params.pid) return '';
  // Sorted so the same search always serialises identically, which is what
  // makes this usable as a cache key. The comparison is a plain one rather
  // than `localeCompare`, whose ordering depends on the runtime's locale — a
  // key that sorts differently on two machines is not a key. `type` is left
  // out because it never varies.
  return Object.entries(params)
    .filter(([key]) => key !== 'type')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}
