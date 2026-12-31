/**
 * Memory management API — the Host half of the plugin's sidebar management
 * page.
 *
 * Read operations answer GET /memory-api, write operations answer POST
 * /memory-api/mutate. Two host generations register routes differently, and
 * this module keeps both adaptations side by side (register-time
 * auto-detection, `apiRouteStyle` config override):
 *
 * - **raw** — @deepseek-ai/dsh-host-webserver 0.2.x:
 *   `{ kind: 'exact' | 'prefix', path, handler(request, response) }` with
 *   raw Node req/res (the shape the host's own /api channel registers).
 *   Detected by the host exposing the `exact`/`prefixes` match tables.
 *
 * - **resource** — hosts with the fetch-Request/Response route API:
 *   `{ kind: 'handler' | 'resource', path, resource(request) → Response }`
 *   (WebResourceRoute). This is the original adaptation, preserved
 *   verbatim — including the `{ headers }` wrapper passed to
 *   `connection.requestRejection` and the absence of a read try/catch (a
 *   facade throw propagates to the host dispatcher, as designed there).
 *
 * Both paths apply the same trust gate as the /api bridge — the Host/Origin
 * fence plus an authenticated browser Peer (`connection.requestRejection`)
 * — so a random web page or an unauthenticated local process can neither
 * read nor mutate memory. The op dispatch itself (the switch over
 * `searchParams` and the mutate facade call) is shared between the
 * transports; only the transport envelope differs.
 */

import { WebRouteKind, ResourceRouteKind } from './route-kind.js';

/** The pure op table both transports share: searchParams + facade in,
 *  { status, payload } out. Facade throws propagate (each transport decides
 *  its own failure envelope: raw answers 500 JSON, resource lets it fly). */
function dispatchReadOp(searchParams, facade) {
  const op = searchParams.get('op') ?? 'overview';
  const page = (name) => Number(searchParams.get(name) ?? 0);
  const str = (name, fallback = '') => searchParams.get(name) ?? fallback;
  const flag = (name) => searchParams.get(name) === 'true';
  switch (op) {
    case 'overview':
      return { status: 200, payload: facade.overview() };
    case 'records':
      return { status: 200, payload: facade.records({
        kind: str('kind', 'fact'),
        query: str('query'),
        prefix: str('prefix'),
        includeDeleted: flag('includeDeleted'),
        offset: page('offset'),
        limit: Math.min(500, Math.max(1, page('limit') || 100)),
      }) };
    case 'record':
      return { status: 200, payload: facade.record({ kind: str('kind', 'fact'), id: str('id') }) };
    case 'files':
      return { status: 200, payload: facade.docs() };
    case 'historyDays':
      return { status: 200, payload: facade.historyDays() };
    case 'history':
      return { status: 200, payload: facade.history(str('day')) };
    case 'pins':
      return { status: 200, payload: facade.pins() };
    case 'audit':
      return { status: 200, payload: facade.audit({
        offset: page('offset'),
        limit: Math.min(500, Math.max(1, page('limit') || 100)),
        memoryType: str('memoryType'),
        eventType: str('eventType'),
      }) };
    default:
      return { status: 400, payload: { error: `unknown op ${op}` } };
  }
}

export function createMemoryApi(facade, { webServer, connection, log, apiRouteStyle }) {
  // Resolved per request: getOrigin() throws before the port binds, and a
  // plugin can activate ahead of the listener.
  const guiOrigin = () => {
    try { return webServer?.getOrigin?.() ?? null; } catch { return null; }
  };

  function originAllowed(request) {
    // GET resource routes carry a fetch Request (headers.get); POST handler
    // routes and raw req/res carry the IncomingMessage headers object.
    const headerOrigin = typeof request.headers?.get === 'function'
      ? request.headers.get('origin')
      : request.headers?.origin;
    if (!headerOrigin) return true; // non-browser client
    const origin = guiOrigin();
    if (!origin) return true; // no GUI origin known; loopback server
    return headerOrigin === origin;
  }

  /** Same trust gate the /api bridge applies: Host/Origin fence + an
   *  authenticated live browser Peer. `connection` is optional on hosts
   *  without it; then the Origin check alone guards mutations. */
  function rejectionStatus(request) {
    const headerOrigin = typeof request.headers?.get === 'function'
      ? request.headers.get('origin')
      : request.headers?.origin;
    if (headerOrigin && !originAllowed(request)) return 403;
    if (connection) {
      const rejection = connection.requestRejection({ headers: request.headers });
      if (rejection !== undefined) return rejection;
      return undefined;
    }
    return undefined;
  }

  // ── shared read/mutate cores (transport-neutral) ─────────────────────────

  function readCore(searchParams) {
    return dispatchReadOp(searchParams, facade);
  }

  async function mutateCore(request) {
    const body = JSON.parse(await readBody(request));
    const result = await facade.mutate(body);
    return { status: result?.error ? 400 : 200, payload: result, action: body?.action };
  }

  // ── raw transport (webserver 0.2.x: exact/prefix + handler(req, res)) ────

  function sendJson(response, status, payload) {
    if (response.headersSent) { response.destroy(); return; }
    response.statusCode = status;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(payload));
  }

  async function readRaw(request, response) {
    const rejection = rejectionStatus(request);
    if (rejection !== undefined) {
      sendJson(response, rejection, { error: 'unauthorized' });
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { error: 'method not allowed' });
      return;
    }
    // Raw request URLs are path+query against the listener authority.
    const url = new URL(request.url ?? '/', 'http://localhost');
    try {
      const { status, payload } = readCore(url.searchParams);
      sendJson(response, status, payload);
    } catch (error) {
      log(`read failed: ${error?.message ?? error}`);
      sendJson(response, 500, { error: String(error?.message ?? error) });
    }
  }

  async function mutateRaw(request, response) {
    if (rejectionStatus(request) !== undefined) {
      sendJson(response, 401, { error: 'unauthorized' });
      return;
    }
    let core;
    try {
      core = await mutateCore(request);
    } catch (error) {
      // invalid JSON body, oversized body — the mutate write itself never ran
      sendJson(response, 400, { error: 'invalid JSON body' });
      return;
    }
    try {
      sendJson(response, core.status, core.payload);
    } catch (error) {
      log(`mutate ${core.action} failed: ${error?.message ?? error}`);
      sendJson(response, 500, { error: String(error?.message ?? error) });
    }
  }

  function registerRaw() {
    const disposers = [];
    // Raw exact routes, the shape webserver 0.2.x's match() dispatches to
    // route.handler(request, response). The dispatcher awaits the handler
    // and turns a throw into a bare 400, so each handler guards its own
    // error path and owns the response body.
    disposers.push(webServer.register({
      kind: WebRouteKind.EXACT,
      path: '/memory-api',
      handler: (request, response) => readRaw(request, response),
    }));
    disposers.push(webServer.register({
      kind: WebRouteKind.EXACT,
      path: '/memory-api/mutate',
      handler: (request, response) => mutateRaw(request, response),
    }));
    log('memory management API registered at /memory-api (raw req/res routes)');
    return () => { for (const disposer of disposers) { try { disposer?.(); } catch { /* best effort */ } } };
  }

  // ── resource transport (fetch Request/Response hosts — original form) ────

  async function readResource(request) {
    const rejection = rejectionStatus(request);
    if (rejection !== undefined) {
      return Response.json({ error: 'unauthorized' }, { status: rejection });
    }
    const url = new URL(request.url);
    const { status, payload } = readCore(url.searchParams);
    return Response.json(payload, { status });
  }

  async function mutateResource(request, response) {
    const json = (status, body) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(body));
    };
    if (rejectionStatus(request) !== undefined) {
      json(401, { error: 'unauthorized' });
      return;
    }
    let core;
    try {
      core = await mutateCore(request);
    } catch {
      json(400, { error: 'invalid JSON body' });
      return;
    }
    try {
      json(core.status, core.payload);
    } catch (error) {
      log(`mutate ${core.action} failed: ${error?.message ?? error}`);
      json(500, { error: String(error?.message ?? error) });
    }
  }

  function registerResource() {
    const disposers = [];
    disposers.push(webServer.register({
      kind: ResourceRouteKind.RESOURCE,
      path: '/memory-api',
      resource: async (request) => readResource(request),
    }));
    disposers.push(webServer.register({
      kind: ResourceRouteKind.HANDLER,
      path: '/memory-api/mutate',
      handler: (request, response) => mutateResource(request, response),
    }));
    log('memory management API registered at /memory-api (resource routes)');
    return () => { for (const disposer of disposers) { try { disposer?.(); } catch { /* best effort */ } } };
  }

  // ── mode selection ────────────────────────────────────────────────────────

  /** 'raw' for webserver 0.2.x hosts (exact/prefix match tables present),
   *  'resource' for fetch-Request/Response hosts, overridable via the
   *  apiRouteStyle config ('auto' | 'raw' | 'resource'). */
  function resolveMode() {
    const style = apiRouteStyle ?? 'auto';
    if (style === 'raw' || style === 'resource') return style;
    const rawHost = webServer?.exact instanceof Map && webServer?.prefixes instanceof Map;
    return rawHost ? 'raw' : 'resource';
  }

  return {
    mode: resolveMode(),
    register() {
      return resolveMode() === 'resource' ? registerResource() : registerRaw();
    },
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error('body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}
