import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { StreamManager } from '../src/stream/stream-manager.js';
import { PiSpacePusher } from '../src/sink/pispace-pusher.js';
import { StubDetector } from '../src/detector/stub-backend.js';
import { decide, readAccessKeys, readEnforceMode, routeLevel } from '../src/access.js';
import type { AppConfig } from '../src/types.js';

const KEYS = {
  PIPERCEPTION_KEY_VIEW: 'key-view',
  PIPERCEPTION_KEY_CONTENT_CREATION: 'key-content',
  PIPERCEPTION_KEY_OPERATE: 'key-operate',
  PIPERCEPTION_KEY_SETUP: 'key-setup',
  PIPERCEPTION_KEY_ADMIN: 'key-admin',
};

function appFor(mode: 'off' | 'log' | 'on') {
  const pusher = new PiSpacePusher('http://127.0.0.1:3203');
  const streamManager = new StreamManager(pusher, false);
  streamManager.addStream({ cameraId: 'cam1', sourceType: 'mock', enabled: false }, new StubDetector([]));
  const config = {
    port: 3202,
    host: '127.0.0.1',
    pispaceUrl: 'http://127.0.0.1:3203',
    autoPushPiSpace: false,
    defaultFps: 10,
    streams: [],
    access: { mode, keys: readAccessKeys(KEYS, 'PIPERCEPTION') },
  } as AppConfig;
  return createServer(streamManager, pusher, config);
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

test('access: flag, keys, classes', () => {
  assert.equal(readEnforceMode({}, 'PIPERCEPTION'), 'off');
  const keys = readAccessKeys(KEYS, 'PIPERCEPTION');
  assert.equal(routeLevel('GET', '/api/v1/streams'), 'view');
  assert.equal(routeLevel('POST', '/api/v1/streams/:cameraId/stop'), 'setup');
  assert.equal(routeLevel('POST', '/api/v1/streams/:cameraId/path'), 'operate');
  assert.equal(routeLevel('PUT', '/api/v1/settings'), 'setup');
  assert.equal(routeLevel('DELETE', '/api/v1/feeds/x'), 'admin');
  assert.equal(decide('POST', '/api/v1/feeds/start', 'Bearer key-operate', keys).status, 403);
});

test('access off: open as before', async (t) => {
  const app = appFor('off');
  t.after(() => app.close());
  assert.ok(![401, 403].includes((await app.inject({ method: 'POST', url: '/api/v1/streams/cam1/stop' })).statusCode));
});

test('access log: refused requests are still served', async (t) => {
  const app = appFor('log');
  t.after(() => app.close());
  assert.ok(![401, 403].includes((await app.inject({ method: 'POST', url: '/api/v1/streams/cam1/stop', headers: auth('key-view') })).statusCode));
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/streams' })).statusCode, 200);
});

test('access on: levels enforced, health and dashboard open', async (t) => {
  const app = appFor('on');
  t.after(() => app.close());
  assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.notEqual((await app.inject({ method: 'GET', url: '/' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/streams' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/streams', headers: auth('key-view') })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/streams/cam1/stop', headers: auth('key-operate') })).statusCode, 403);
  assert.notEqual((await app.inject({ method: 'POST', url: '/api/v1/streams/cam1/stop', headers: auth('key-setup') })).statusCode, 403);
  assert.notEqual((await app.inject({ method: 'POST', url: '/api/v1/streams/cam1/path', headers: auth('key-operate'), payload: { path: 'altar' } })).statusCode, 403);
});
