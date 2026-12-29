import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUSY_RETRY_MS, FeedManager } from '../src/ingest/feed-manager.js';
import { FrameHub } from '../src/ingest/frame-hub.js';
import { StreamManager } from '../src/stream/stream-manager.js';
import { LazyDetector } from '../src/detector/lazy.js';
import { readSettings, writeSettings } from '../src/settings-store.js';
import { DETECT_JOB_TYPE, encodeFrameLine } from '../src/fleet/detect-protocol.js';

const person = { rect: { x: 0.3, y: 0.2, w: 0.1, h: 0.5 }, score: 0.9, classIndex: 0, label: 'person' };
const line = encodeFrameLine(1, 20, [person]);

const until = async (cond: () => boolean, ms = 1000) => {
  for (let t = 0; t < ms && !cond(); t += 5) await new Promise((r) => setTimeout(r, 5));
};

/** A fleet whose detection worker can be switched off; records what was submitted. */
function fakeFleet() {
  const state = { pc: true, placeMs: 1, submitted: [] as any[], cancelled: 0, out: [] as PassThrough[] };
  const factory = () => ({
    async capabilities() {
      return { capabilities: state.pc ? [`type:${DETECT_JOB_TYPE}`] : ['normal'] };
    },
    async submit(spec: any) {
      state.submitted.push(spec);
      const job: any = new EventEmitter();
      job.id = `job_${state.submitted.length}`;
      job.state = 'queued';
      job.variant = null;
      job.cancel = async () => void state.cancelled++;
      const out = new PassThrough();
      state.out.push(out);
      job.stdout = async () => out;
      if (state.pc || spec.type !== DETECT_JOB_TYPE) {
        setTimeout(() => {
          job.state = 'running';
          job.emit('event', { state: 'running', variant: null });
        }, state.placeMs);
      }
      return job;
    },
  });
  return { state, factory };
}

function setup(placement: 'operator-pc' | 'operator-pc-or-pi' = 'operator-pc') {
  const fleet = fakeFleet();
  const clock = { t: 1_000_000 };
  const streams = new StreamManager(undefined, false);
  const hub = new FrameHub();
  hub.addConsumer(streams.asFrameConsumer());
  const fm = new FeedManager(streams, {
    mediaMtxRtspBaseUrl: 'rtsp://127.0.0.1:8554',
    fffleetUrl: 'http://127.0.0.1:5000',
    hub,
    fleetFactory: fleet.factory,
    placement,
    now: () => clock.t,
    remote: { mode: 'auto', placementTimeoutMs: 40, checkIntervalMs: 30_000 },
  });
  fm.setupFeed({ cameraId: 'cam1', sourceType: 'mediamtx', width: 4, height: 2, fps: 5 });
  const local = () => fleet.state.submitted.filter((s) => s.type !== DETECT_JOB_TYPE).length;
  return { fm, streams, hub, fleet: fleet.state, clock, local, feed: () => fm.getFeed('cam1')! };
}

const stream = (s: ReturnType<typeof setup>) => s.streams.getAllStreams()[0]!;

test('operator-pc: without the PC the feed waits, and nothing runs on the Pi', async () => {
  const s = setup();
  s.fleet.pc = false;
  assert.equal(await s.fm.startFeed('cam1'), true);
  assert.equal(s.feed().status, 'waiting');
  assert.equal(s.feed().waitReason, 'pc-away');
  assert.equal(s.fleet.submitted.length, 0);
  assert.equal(stream(s).status, 'degraded');

  s.fleet.pc = true;
  s.clock.t += 30_000;
  await s.fm.checkRemote();
  assert.equal(s.feed().status, 'active');
  assert.equal(s.feed().detection, 'remote');
  assert.deepEqual(s.fleet.submitted[0].requires, ['host:operator-pc']);
  await s.fm.stopAll();
});

test('operator-pc: when the PC goes away the feed waits, unknown rather than empty', async () => {
  const s = setup();
  await s.fm.startFeed('cam1');
  s.fleet.out[0]!.write(line);
  await until(() => stream(s).trackCount === 1 || s.feed().framesIngested > 0);
  s.fleet.pc = false;
  s.fleet.out[0]!.end();
  await until(() => s.feed().status === 'waiting');
  assert.equal(s.feed().waitReason, 'pc-away');
  assert.equal(stream(s).trackCount, 0);
  assert.deepEqual(stream(s).degradedReasons, ['no-detector']);
  assert.equal(s.local(), 0);
  await s.fm.stopAll();
});

test('operator-pc: a job that ends while the worker is there is job-failed', async () => {
  const s = setup();
  await s.fm.startFeed('cam1');
  s.fleet.out[0]!.end();
  await until(() => s.feed().status === 'waiting');
  assert.equal(s.feed().waitReason, 'job-failed');
  assert.equal(s.local(), 0);
  await s.fm.stopAll();
});

test('operator-pc: a PC with less than one picture a second is too busy, and is tried again later', async () => {
  const s = setup();
  await s.fm.startFeed('cam1');
  for (let i = 0; i < 6; i++) {
    s.fleet.out[0]!.write(line);
    await until(() => s.feed().framesIngested === i + 1);
    await s.fm.checkHealth();
    s.clock.t += 2000;
  }
  await s.fm.checkHealth();
  assert.equal(s.feed().status, 'waiting');
  assert.equal(s.feed().waitReason, 'pc-busy');
  assert.equal(s.fleet.cancelled, 1);
  await s.fm.checkRemote();
  assert.equal(s.fleet.submitted.length, 1, 'not before the retry time');
  s.clock.t += BUSY_RETRY_MS;
  await s.fm.checkRemote();
  assert.equal(s.fleet.submitted.length, 2);
  await s.fm.stopAll();
});

test('a silent job makes the camera unknown after 5 s and is given up after 20 s', async () => {
  const s = setup();
  await s.fm.startFeed('cam1');
  s.clock.t += 5000;
  await s.fm.checkHealth();
  assert.deepEqual(stream(s).degradedReasons, ['no-detector']);
  assert.equal(s.feed().status, 'active');
  s.clock.t += 15_000;
  await s.fm.checkHealth();
  assert.equal(s.feed().waitReason, 'no-picture');
  await s.fm.stopAll();
});

test('changing the placement moves a running feed', async () => {
  const s = setup('operator-pc-or-pi');
  s.fleet.pc = false;
  await s.fm.startFeed('cam1');
  assert.equal(s.feed().detection, 'local');
  await s.fm.setPlacement('operator-pc');
  assert.equal(s.feed().status, 'waiting');
  assert.equal(s.fleet.cancelled, 1, 'the job on the Pi is cancelled');
  await s.fm.setPlacement('operator-pc-or-pi');
  assert.equal(s.feed().status, 'active');
  assert.equal(s.feed().detection, 'local');
  await s.fm.stopAll();
});

test('stopping while a job is being placed cancels it and leaves the feed off', async () => {
  const s = setup();
  s.fleet.placeMs = 30;
  const starting = s.fm.startFeed('cam1');
  await until(() => s.fleet.submitted.length === 1, 200);
  await s.fm.stopFeed('cam1');
  assert.equal(await starting, false);
  assert.equal(s.feed().status, 'stopped');
  assert.ok(s.fleet.cancelled >= 1);
  await s.fm.stopAll();
});

test('the detector of this process is not loaded while it may not detect', async () => {
  let loads = 0;
  let allowed = false;
  const d = new LazyDetector(
    async () => (loads++, { detector: { name: 'onnx', detect: async () => [person] }, info: { name: 'onnx' } }),
    () => allowed
  );
  assert.deepEqual(await d.detect(), []);
  assert.equal(loads, 0);
  allowed = true;
  assert.equal((await d.detect()).length, 1);
  await d.detect();
  assert.equal(loads, 1);
  assert.equal(d.info.name, 'onnx');
});

test('the placement survives a restart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-')), 'data', 'settings.json');
  assert.deepEqual(readSettings(file), {});
  writeSettings(file, { placement: 'operator-pc-or-pi' });
  assert.deepEqual(readSettings(file), { placement: 'operator-pc-or-pi' });
});
