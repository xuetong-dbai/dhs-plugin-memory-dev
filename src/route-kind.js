/**
 * WebRoute.kind vocabularies per host generation. Two API generations exist
 * and the management API auto-detects between them (see src/api.js):
 *
 * - **raw hosts** (@deepseek-ai/dsh-host-webserver 0.2.x, lib/index.js
 *   `register()`): kind picks the match table — `'exact'` matches the
 *   pathname verbatim, `'prefix'` longest-prefix-wins — and every route
 *   must provide a raw Node `handler(request, response)`.
 *
 * - **resource hosts** (fetch-Request/Response route API,
 *   `dsh-host-webserver/src/index.ts:52-75`): `'handler'` routes own the
 *   raw response lifecycle, `'resource'` routes return a `Response`.
 *   Registering a resource-shaped route on a raw host 400s every request
 *   (the route object has no `.handler` for the dispatcher to call); the
 *   reverse pairing fails the same way — hence auto-detection + the
 *   `apiRouteStyle` config override.
 */
export const WebRouteKind = {
  EXACT: 'exact',
  PREFIX: 'prefix',
};

export const ResourceRouteKind = {
  HANDLER: 'handler',
  RESOURCE: 'resource',
};
