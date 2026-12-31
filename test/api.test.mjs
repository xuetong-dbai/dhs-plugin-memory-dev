/**
 * Management API contract tests — the layer the regression host skips (it
 * injects no webServer, so apply() never registers the routes).
 *
 * The mock webServer replicates @deepseek-ai/dsh-host-webserver 0.2.1-rc.3:
 * register() files a route by kind ('exact' table, else prefix table,
 * duplicate (kind, path) throws) and match() resolves exact hits first, then
 * longest prefix. Handlers receive raw (req, res) and own the response; a
 * dispatcher-level throw would surface as the host's bare 400 fallback, so
 * every assertion here pins the status the route itself wrote.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMemoryApi } from '../src/api.js';

const GUI_ORIGIN = 'http://127.0.0.1:51999';

function makeWebServer() {
  const exact = new Map(), prefixes = new Map();
  return {
    exact, prefixes,
    register(route) {
      const table = route.kind === 'exact' ? exact : prefixes;
      if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      table.set(route.path, route);
      return () => table.delete(route.path);
    },
    match(pathname) {
      const hit = exact.get(pathname);
      if (hit !== undefined) return hit;
      let best;
      for (const [prefix, route] of prefixes) {
        if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
        if (best === undefined || prefix.length > best.path.length) best = route;
      }
      return best;
    },
    getOrigin() { return GUI_ORIGIN; },
  };
}

function makeConnection({ authed = true } = {}) {
  return {
    requestRejection(request) {
      if (!authed) return 401;
      return undefined; // Host/Origin fence + browser Peer both pass
    },
  };
}

function makeReq({ method = 'GET', url = '/memory-api', headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  return req;
}

function makeRes() {
  return {
    headersSent: false,
    statusCode: 0,
    headers: {},
    body: '',
    ended: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    end(body) { this.headersSent = true; this.ended = true; this.body = body ?? ''; },
    destroy() { this.destroyed = true; },
  };
}

/** Dispatch through the mock webServer exactly as the host listener does:
 *  resolve the route by pathname, call handler(req, res), stream the body,
 *  await the handler's promise. */
async function dispatch(server, req, res, body) {
  const route = server.match(new URL(req.url, 'http://localhost').pathname);
  if (route === undefined) { res.statusCode = 404; res.end(); return res; }
  const done = route.handler(req, res);
  if (body !== undefined) {
    req.emit('data', Buffer.from(body));
    req.emit('end');
  }
  await done;
  return res;
}

function stubFacade(overrides = {}) {
  return {
    overview: () => ({ layers: { facts: 3 }, decayRate: 0.01 }),
    records: () => ({ records: [] }),
    record: () => ({ key: 'pref.x', value: 'y' }),
    docs: () => ({ preferences: '', projects: '' }),
    historyDays: () => ({ days: [] }),
    history: () => ({ day: '', text: '' }),
    pins: () => ({ pins: [] }),
    audit: () => ({ events: [] }),
    mutate: async (body) => (body?.action === 'explode' ? { error: 'refused by gate' } : { ok: true, action: body?.action }),
    ...overrides,
  };
}

function setup({ authed = true, facade = stubFacade(), webServer = makeWebServer(), apiRouteStyle } = {}) {
  const logs = [];
  const api = createMemoryApi(facade, {
    webServer,
    connection: makeConnection({ authed }),
    log: (message) => logs.push(message),
    apiRouteStyle,
  });
  const dispose = api.register();
  return { webServer, logs, dispose, mode: api.mode };
}

/** A fetch-Request/Response host (the original adaptation target): no
 *  exact/prefix match tables, routes keyed by path — RESOURCE routes take a
 *  fetch Request and return a Response, HANDLER routes own raw req/res. */
function makeResourceHost() {
  const routes = new Map();
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    getOrigin() { return GUI_ORIGIN; },
  };
}

test('routes register as raw exact routes with callable handlers', () => {
  const { webServer, dispose } = setup();
  try {
    assert.equal(webServer.exact.size, 2);
    for (const path of ['/memory-api', '/memory-api/mutate']) {
      const route = webServer.exact.get(path);
      assert.ok(route, `route ${path} registered`);
      assert.equal(route.kind, 'exact');
      assert.equal(typeof route.handler, 'function', `route ${path} has a raw handler — the missing .handler is what 400s the host`);
    }
  } finally { dispose(); }
});

test('GET overview answers 200 JSON through the raw response', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ url: '/memory-api' }), makeRes());
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(res.body), { layers: { facts: 3 }, decayRate: 0.01 });
  } finally { dispose(); }
});

test('query parameters reach the facade ops', async () => {
  const seen = [];
  const facade = stubFacade({ records: (params) => { seen.push(params); return { records: [] }; } });
  const { webServer, dispose } = setup({ facade });
  try {
    const res = await dispatch(webServer, makeReq({ url: '/memory-api?op=records&kind=lesson&limit=5&includeDeleted=true' }), makeRes());
    assert.equal(res.statusCode, 200);
    assert.equal(seen[0].kind, 'lesson');
    assert.equal(seen[0].limit, 5);
    assert.equal(seen[0].includeDeleted, true);
  } finally { dispose(); }
});

test('unknown op answers 400 from the route itself', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ url: '/memory-api?op=sidebar' }), makeRes());
    assert.equal(res.statusCode, 400);
    assert.match(JSON.parse(res.body).error, /unknown op/);
  } finally { dispose(); }
});

test('unauthenticated request answers 401', async () => {
  const { webServer, dispose } = setup({ authed: false });
  try {
    const res = await dispatch(webServer, makeReq(), makeRes());
    assert.equal(res.statusCode, 401);
    assert.deepEqual(JSON.parse(res.body), { error: 'unauthorized' });
  } finally { dispose(); }
});

test('cross-origin browser request answers 403 before the facade runs', async () => {
  let called = 0;
  const facade = stubFacade({ overview: () => { called += 1; return {}; } });
  const { webServer, dispose } = setup({ facade });
  try {
    const res = await dispatch(webServer, makeReq({ headers: { origin: 'http://evil.example' } }), makeRes());
    assert.equal(res.statusCode, 403);
    assert.equal(called, 0);
  } finally { dispose(); }
});

test('same-origin browser request passes the fence', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ headers: { origin: GUI_ORIGIN } }), makeRes());
    assert.equal(res.statusCode, 200);
  } finally { dispose(); }
});

test('POST to the read route answers 405', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ method: 'POST', url: '/memory-api' }), makeRes(), '{}');
    assert.equal(res.statusCode, 405);
  } finally { dispose(); }
});

test('mutate POST passes JSON to the facade and answers 200', async () => {
  const seen = [];
  const facade = stubFacade({ mutate: async (body) => { seen.push(body); return { ok: true }; } });
  const { webServer, dispose } = setup({ facade });
  try {
    const res = await dispatch(webServer, makeReq({ method: 'POST', url: '/memory-api/mutate' }), makeRes(), '{"action":"write_fact"}');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen[0], { action: 'write_fact' });
    assert.deepEqual(JSON.parse(res.body), { ok: true });
  } finally { dispose(); }
});

test('facade refusal surfaces as 400 with its error body', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ method: 'POST', url: '/memory-api/mutate' }), makeRes(), '{"action":"explode"}');
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: 'refused by gate' });
  } finally { dispose(); }
});

test('invalid JSON body answers 400', async () => {
  const { webServer, dispose } = setup();
  try {
    const res = await dispatch(webServer, makeReq({ method: 'POST', url: '/memory-api/mutate' }), makeRes(), '{nope');
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid JSON body' });
  } finally { dispose(); }
});

test('facade throw answers 500 and keeps the log', async () => {
  const facade = stubFacade({ overview: () => { throw new Error('db locked'); } });
  const { webServer, dispose, logs } = setup({ facade });
  try {
    const res = await dispatch(webServer, makeReq(), makeRes());
    assert.equal(res.statusCode, 500);
    assert.deepEqual(JSON.parse(res.body), { error: 'db locked' });
    assert.ok(logs.some((entry) => entry.includes('db locked')));
  } finally { dispose(); }
});

test('dispose removes both routes from the tables', () => {
  const { webServer, dispose } = setup();
  dispose();
  assert.equal(webServer.exact.size, 0);
});

// ── resource transport: the original adaptation target ──────────────────────

function resourceRequest(path, { method = 'GET', headers = {} } = {}) {
  return new Request(`http://localhost:51999${path}`, { method, headers });
}

async function dispatchResourceMutate(host, body) {
  const route = host.routes.get('/memory-api/mutate');
  const req = makeReq({ method: 'POST', url: '/memory-api/mutate' });
  const res = makeRes();
  const done = route.handler(req, res);
  req.emit('data', Buffer.from(JSON.stringify(body)));
  req.emit('end');
  await done;
  return res;
}

test('resource hosts auto-detect and register the original route shapes', () => {
  const host = makeResourceHost();
  const { dispose, mode } = setup({ webServer: host });
  try {
    assert.equal(mode, 'resource');
    assert.equal(host.routes.size, 2);
    const readRoute = host.routes.get('/memory-api');
    assert.equal(readRoute.kind, 'resource');
    assert.equal(typeof readRoute.resource, 'function');
    const mutateRoute = host.routes.get('/memory-api/mutate');
    assert.equal(mutateRoute.kind, 'handler');
    assert.equal(typeof mutateRoute.handler, 'function');
  } finally { dispose(); }
});

test('resource mode: GET overview returns a 200 Response', async () => {
  const host = makeResourceHost();
  const { dispose } = setup({ webServer: host });
  try {
    const response = await host.routes.get('/memory-api').resource(resourceRequest('/memory-api'));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { layers: { facts: 3 }, decayRate: 0.01 });
  } finally { dispose(); }
});

test('resource mode: unknown op answers a 400 Response', async () => {
  const host = makeResourceHost();
  const { dispose } = setup({ webServer: host });
  try {
    const response = await host.routes.get('/memory-api').resource(resourceRequest('/memory-api?op=sidebar'));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /unknown op/);
  } finally { dispose(); }
});

test('resource mode: unauthenticated request answers a 401 Response', async () => {
  const host = makeResourceHost();
  const { dispose } = setup({ webServer: host, authed: false });
  try {
    const response = await host.routes.get('/memory-api').resource(resourceRequest('/memory-api'));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  } finally { dispose(); }
});

test('resource mode: mutate POST rides the raw handler and answers 200', async () => {
  const seen = [];
  const facade = stubFacade({ mutate: async (body) => { seen.push(body); return { ok: true }; } });
  const host = makeResourceHost();
  const { dispose } = setup({ webServer: host, facade });
  try {
    const res = await dispatchResourceMutate(host, { action: 'write_fact' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen[0], { action: 'write_fact' });
    assert.deepEqual(JSON.parse(res.body), { ok: true });
  } finally { dispose(); }
});

test('resource mode: cross-origin request answers 403 before the facade runs', async () => {
  let called = 0;
  const facade = stubFacade({ overview: () => { called += 1; return {}; } });
  const host = makeResourceHost();
  const { dispose } = setup({ webServer: host, facade });
  try {
    const response = await host.routes.get('/memory-api').resource(resourceRequest('/memory-api', { headers: { origin: 'http://evil.example' } }));
    assert.equal(response.status, 403);
    assert.equal(called, 0);
  } finally { dispose(); }
});

test('apiRouteStyle override forces the mode in both directions', () => {
  // raw host forced to resource shapes
  const rawHost = makeWebServer();
  const forcedResource = setup({ webServer: rawHost, apiRouteStyle: 'resource' });
  try {
    assert.equal(forcedResource.mode, 'resource');
    assert.equal(rawHost.exact.size, 0);
    assert.equal(rawHost.prefixes.size, 2);
  } finally { forcedResource.dispose(); }
  // resource host forced to raw shapes
  const resourceHost = makeResourceHost();
  const forcedRaw = setup({ webServer: resourceHost, apiRouteStyle: 'raw' });
  try {
    assert.equal(forcedRaw.mode, 'raw');
    const readRoute = resourceHost.routes.get('/memory-api');
    assert.equal(readRoute.kind, 'exact');
    assert.equal(typeof readRoute.handler, 'function');
  } finally { forcedRaw.dispose(); }
});

for (const [mode, createHost] of [['raw', makeWebServer], ['resource', makeResourceHost]]) {
  function mutationFixture(t) {
    const server = createHost();
    let calls = 0;
    const { logs, dispose } = setup({ webServer: server, facade: stubFacade({
      async mutate() { calls++; throw new Error('db locked'); },
    }) });
    t.after(dispose);
    const router = mode === 'raw' ? server : { match: path => server.routes.get(path) };
    const send = (method, body) => dispatch(router, makeReq({ method, url: '/memory-api/mutate' }), makeRes(), body);
    return { send, logs, calls: () => calls };
  }

  test(mode + ': malformed JSON and storage errors have distinct responses', async t => {
    const { send, logs, calls } = mutationFixture(t);
    assert.equal((await send('POST', '{')).statusCode, 400);
    assert.equal(calls(), 0);
    const res = await send('POST', '{"action":"write_fact"}');
    assert.equal(res.statusCode, 500);
    assert.equal(calls(), 1);
    assert.doesNotMatch(res.body, /db locked|invalid JSON/);
    assert.ok(logs.some(line => line.includes('write_fact failed: db locked')));
  });

  test(mode + ': reject non-POST mutations before dispatch', async t => {
    const { send, calls } = mutationFixture(t);
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const res = await send(method, '{}');
      assert.equal(res.statusCode, 405);
      assert.equal(res.headers.allow, 'POST');
    }
    assert.equal(calls(), 0);
  });
}
