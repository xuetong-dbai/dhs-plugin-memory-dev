/**
 * Memory management API — the Host half of the plugin's sidebar management
 * page.
 *
 * Read operations answer GET /memory-api (WebResourceRoute); write
 * operations answer POST /memory-api/mutate (WebRoute handler). This
 * mirrors KiroCrew's dashboard memory handlers (dashboard/handlers/
 * memory.py, memory_edit.py) at the scale of a host plugin: same CAS
 * markdown writes, same soft-delete/restore semantics, the audit trail is
 * the memory_events table.
 *
 * Writes check the request Origin against the web GUI origin when the
 * header is present (browser same-origin fetch), so a random web page
 * cannot mutate memory cross-origin; loopback tooling without an Origin
 * header is admitted, matching the asset routes' local trust posture.
 */

import { WebRouteKind } from './route-kind.js';

export function createMemoryApi(facade, { webServer, connection, log }) {
  // Resolved per request: getOrigin() throws before the port binds, and a
  // plugin can activate ahead of the listener.
  const guiOrigin = () => {
    try { return webServer?.getOrigin?.() ?? null; } catch { return null; }
  };

  function originAllowed(request) {
    // GET resource routes carry a fetch Request (headers.get); POST handler
    // routes carry the raw IncomingMessage (headers object).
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

  async function read(request) {
    const rejection = rejectionStatus(request);
    if (rejection !== undefined) {
      return Response.json({ error: 'unauthorized' }, { status: rejection });
    }
    const url = new URL(request.url);
    const op = url.searchParams.get('op') ?? 'overview';
    const page = (name) => Number(url.searchParams.get(name) ?? 0);
    const str = (name, fallback = '') => url.searchParams.get(name) ?? fallback;
    const flag = (name) => url.searchParams.get(name) === 'true';
    switch (op) {
      case 'overview':
        return Response.json(facade.overview());
      case 'records':
        return Response.json(facade.records({
          kind: str('kind', 'fact'),
          query: str('query'),
          prefix: str('prefix'),
          includeDeleted: flag('includeDeleted'),
          offset: page('offset'),
          limit: Math.min(500, Math.max(1, page('limit') || 100)),
        }));
      case 'record':
        return Response.json(facade.record({ kind: str('kind', 'fact'), id: str('id') }));
      case 'files':
        return Response.json(facade.docs());
      case 'historyDays':
        return Response.json(facade.historyDays());
      case 'history':
        return Response.json(facade.history(str('day')));
      case 'pins':
        return Response.json(facade.pins());
      case 'audit':
        return Response.json(facade.audit({
          offset: page('offset'),
          limit: Math.min(500, Math.max(1, page('limit') || 100)),
          memoryType: str('memoryType'),
          eventType: str('eventType'),
        }));
      default:
        return Response.json({ error: `unknown op ${op}` }, { status: 400 });
    }
  }

  async function mutate(request, response) {
    const json = (status, body) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify(body));
    };
    if (rejectionStatus(request) !== undefined) {
      json(401, { error: 'unauthorized' });
      return;
    }
    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch {
      json(400, { error: 'invalid JSON body' });
      return;
    }
    try {
      const result = await facade.mutate(body);
      json(result?.error ? 400 : 200, result);
    } catch (error) {
      log(`mutate ${body?.action} failed: ${error?.message ?? error}`);
      json(500, { error: String(error?.message ?? error) });
    }
  }

  return {
    register() {
      const disposers = [];
      disposers.push(webServer.register({
        kind: WebRouteKind.RESOURCE,
        path: '/memory-api',
        resource: async (request) => read(request),
      }));
      disposers.push(webServer.register({
        kind: WebRouteKind.HANDLER,
        path: '/memory-api/mutate',
        handler: (request, response) => mutate(request, response),
      }));
      log('memory management API registered at /memory-api');
      return () => { for (const disposer of disposers) { try { disposer?.(); } catch { /* best effort */ } } };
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

