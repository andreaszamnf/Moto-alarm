import assert from 'node:assert/strict';
import test from 'node:test';
import { FW_MAX_TRIES, FW_OVER_4G, FW_RETRY_MS, WIPE_MAX_OFFERS, compareVersions, validVersion, wipeIsFor } from '../src/firmware.js';
import worker from '../src/index.js';
import { handleReport, setArmed, snapshot } from '../src/logic.js';
import { MemoryStore, getStore } from '../src/store.js';

const T0 = Date.UTC(2026, 10, 18, 10, 0, 0);
const min = (n) => n * 60_000;
const LATEST = { v: '1.2.0', size: 1000, sig: 'ab'.repeat(36) };

test('versions are compared as numbers', () => {
  assert.equal(validVersion('1.10.0'), true);
  assert.equal(validVersion('1.2'), false);
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.2.0', '1.2.0') === 0);
  assert.ok(compareVersions('0.9.0', '1.0.0') < 0);
});

function setup() {
  const store = new MemoryStore();
  // Over Wi-Fi unless a test says otherwise: only then is an update offered.
  const report = (r, now, firmware = LATEST) => handleReport({ store, report: { via: 'wifi', ...r }, now, firmware });
  return { store, report };
}

test('new firmware is offered only to an older board, parked and calm, with enough battery', async () => {
  const { store, report } = setup();
  assert.equal((await report({ reason: 'heartbeat', fw: '1.2.0' }, T0)).update, undefined, 'already up to date');
  assert.equal((await report({ reason: 'heartbeat', fw: '1.3.0' }, T0)).update, undefined, 'newer than the published one');
  assert.equal((await report({ reason: 'ride', fw: '1.1.0' }, T0)).update, undefined, 'not while riding');
  assert.equal((await report({ reason: 'heartbeat', fw: '1.1.0', batt: { pct: 20 } }, T0)).update, undefined, 'not on a low battery');
  assert.equal((await report({ reason: 'heartbeat', fw: '1.1.0' }, T0, null)).update, undefined, 'nothing published');
  assert.equal((await report({ reason: 'heartbeat', fw: '1.1.0', via: '4g' }, T0)).update, undefined, `not over 4G before ${FW_OVER_4G}: it could not read the parts there`);

  const res = await report({ reason: 'heartbeat', fw: '1.1.0', batt: { pct: 80 } }, T0);
  assert.deepEqual(res.update, LATEST);
  assert.equal((await snapshot(store, T0)).firmware.coming, '1.2.0');

  // Never during an alarm.
  const { store: armedStore, report: armedReport } = setup();
  await armedReport({ reason: 'heartbeat', fix: { lat: 37.98, lon: 23.72 }, fw: '1.1.0' }, T0 + FW_RETRY_MS * 9);
  await setArmed({ store: armedStore, armed: true, now: T0 });
  await armedStore.set('fw_offer', null);
  await armedReport({ reason: 'motion', fw: '1.1.0' }, T0 + min(1));
  assert.equal((await armedReport({ reason: 'heartbeat', fw: '1.1.0' }, T0 + min(2))).update, undefined);
});

test('from 1.8.6 on the board also gets updates over 4G, and says why one failed', async () => {
  const NEXT = { ...LATEST, v: '1.8.7' };
  const { store, report } = setup();
  assert.equal((await report({ reason: 'heartbeat', fw: '1.8.5', via: '4g' }, T0, NEXT)).update, undefined, '1.8.5 still waits for Wi-Fi');
  assert.equal((await report({ reason: 'heartbeat', fw: '1.8.6', via: '4g' }, T0, NEXT)).update.v, '1.8.7');

  // The next report tells why the download did not work, and how the modem framed its answer.
  await report({ reason: 'heartbeat', fw: '1.8.6', via: '4g', otaErr: '1.8.7 4g@0 odd: +HTTPREAD: X', hr: '+HTTPREAD: DATA,57|+HTTPREAD: 0' }, T0 + min(15));
  await report({ reason: 'checkin', fw: '1.8.6', via: 'wifi' }, T0 + min(30));
  const device = await store.get('device');
  assert.deepEqual(device.otaErr, { text: '1.8.7 4g@0 odd: +HTTPREAD: X', at: T0 + min(15) }, 'kept until a newer one comes');
  assert.deepEqual(device.hr, { text: '+HTTPREAD: DATA,57|+HTTPREAD: 0', at: T0 + min(15) });
});

test('a board that installs the update is noted in the history', async () => {
  const { store, report } = setup();
  await report({ reason: 'heartbeat', fw: '1.1.0' }, T0);
  const res = await report({ reason: 'boot', fw: '1.2.0' }, T0 + min(4));
  assert.equal(res.update, undefined);
  const events = await store.events(5);
  assert.deepEqual(events[0], { id: events[0].id, ts: T0 + min(4), type: 'fw_updated', data: { from: '1.1.0', to: '1.2.0' } });
  assert.equal((await snapshot(store, T0 + min(5))).firmware.running, '1.2.0');
  assert.equal((await snapshot(store, T0 + min(5))).firmware.coming, null);
});

test('an update that keeps failing is offered 3 times, 6 hours apart, then reported once', async () => {
  const { store, report } = setup();
  let now = T0;
  const offers = [];
  for (let i = 0; i < 20; i++) {
    const res = await report({ reason: i % 2 ? 'boot' : 'heartbeat', fw: '1.1.0' }, now);
    if (res.update) offers.push(now);
    now += 2 * 3_600_000;
  }
  assert.equal(offers.length, FW_MAX_TRIES);
  assert.ok(offers.every((t, i) => i === 0 || t - offers[i - 1] >= FW_RETRY_MS));
  const failed = (await store.events(50)).filter((e) => e.type === 'fw_failed');
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].data, { v: '1.2.0' });
  assert.equal((await snapshot(store, now)).firmware.coming, null);

  // A newer version starts afresh.
  const res = await report({ reason: 'heartbeat', fw: '1.1.0' }, now, { ...LATEST, v: '1.2.1' });
  assert.equal(res.update.v, '1.2.1');
});

test('the board downloads the image in parts, with its own key only', async () => {
  const image = new Uint8Array(70_000).map((_, i) => i % 251);
  const env = {
    APP_PASSWORD: 'p',
    TOKEN_SECRET: 's',
    DEVICE_KEY: 'device-secret',
    FIRMWARE: {
      async get(key, opts) {
        if (key === 'fw/1.2.0.bin' && opts?.type === 'arrayBuffer') return image.buffer.slice(0);
        return null;
      },
    },
  };
  const get = async (query, key = 'device-secret') => {
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    return worker.fetch(new Request(`http://localhost/api/device/firmware?${query}`, { headers }), env, { waitUntil: (p) => p });
  };
  assert.equal((await get('v=1.2.0&from=0&len=16', null)).status, 401);
  assert.equal((await get('v=1.2.0&from=0&len=16', 'wrong')).status, 401);
  assert.equal((await get('v=1.2.0&from=0&len=40000')).status, 400, 'parts are at most 32 KB');
  assert.equal((await get('v=1.3.0&from=0&len=16')).status, 404);
  assert.equal((await get('v=1.2.0&from=70000&len=16')).status, 416);

  const part = new Uint8Array(await (await get('v=1.2.0&from=65536&len=16384')).arrayBuffer());
  assert.equal(part.length, 70_000 - 65_536, 'the last part is shorter');
  assert.deepEqual([...part.slice(0, 4)], [...image.slice(65_536, 65_540)]);
});

test('the erasing program is for one exact version only', () => {
  const wipe = { v: '0.0.1', size: 1000, sig: 'ab', only: '1.8.9' };
  assert.equal(wipeIsFor(wipe, '1.8.9'), true);
  for (const running of ['1.9.2', '1.8.8', '1.8.90', '1.8', '', null, undefined, 189]) assert.equal(wipeIsFor(wipe, running), false, String(running));
  assert.equal(wipeIsFor(null, '1.8.9'), false);
  assert.equal(wipeIsFor({ ...wipe, only: undefined }, '1.8.9'), false);
  assert.equal(wipeIsFor({ ...wipe, size: 0 }, '1.8.9'), false);
  assert.equal(wipeIsFor({ ...wipe, sig: null }, '1.8.9'), false);
});

test('a board on its way out gets only the erasing program, and its reports change nothing', async () => {
  const store = getStore({});
  const reads = [];
  const image = new Uint8Array(40_000).fill(7);
  let wipe = { v: '0.0.1', size: 40_000, sig: 'cd'.repeat(36), only: '1.8.9' };
  const env = {
    APP_PASSWORD: 'p',
    TOKEN_SECRET: 's',
    DEVICE_KEY: 'device-secret',
    FIRMWARE: {
      async get(key) {
        reads.push(key);
        if (key === 'fw/latest') return { v: '1.9.2', size: 1000, sig: 'ab'.repeat(36) };
        if (key === 'fw/wipe') return wipe;
        if (key === 'fw/0.0.1.bin') return image.buffer.slice(0);
        return null;
      },
    },
  };
  const ctx = { waitUntil: (p) => p };
  const send = async (body, key = 'device-secret') => {
    const res = await worker.fetch(
      new Request('http://localhost/api/device/report', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
    return { status: res.status, data: await res.json() };
  };
  // Everything the server keeps except its own note about the board that is leaving.
  const kept = async () => {
    const out = {};
    for (const k of ['device', 'armed', 'alarm', 'fw_offer', 'pending', 'wifi_nets', 'ride', 'trips', 'offline']) out[k] = await store.get(k);
    out.events = await store.events(100);
    out.positions = await store.positions(0, Date.now() + 1e9);
    return out;
  };

  // The board on the bike, armed, with Wi-Fi networks on the server.
  await store.set('wifi_nets', { v: 6, list: [{ ssid: 'home', password: 'secret-password' }] });
  const bike = await send({ reason: 'parked', fw: '1.9.2', via: 'wifi', fix: { lat: 37.98, lon: 23.72 } });
  assert.equal(bike.status, 200);
  assert.equal(bike.data.update, undefined, 'the board on the bike is up to date');
  assert.equal(reads.includes('fw/wipe'), false, 'and costs no extra read');
  await setArmed({ store, armed: true });
  const before = await kept();

  // The board that is leaving, far away and shaken: an alarm, if it were believed.
  for (const reason of ['boot', 'motion', 'checkin']) {
    const out = await send({ reason, fw: '1.8.9', via: 'wifi', batt: { mv: 3900, pct: 60 }, moving: true, fix: { lat: 40.64, lon: 22.94 }, sensor: 'missing', rst: 1 });
    assert.equal(out.status, 200);
    assert.deepEqual(out.data.update, { v: '0.0.1', size: 40_000, sig: wipe.sig });
    assert.equal(out.data.armed, false);
    assert.equal(out.data.track, false);
    assert.deepEqual(Object.keys(out.data).sort(), ['armed', 'checkin', 't', 'track', 'update'], 'no passwords, no contact');
  }
  assert.deepEqual(await kept(), before, 'nothing of the bike changed');
  const seen = await store.get('wipe_seen');
  assert.equal(seen.reports, 3);
  assert.equal(seen.offers, 3);
  assert.equal(seen.pct, 60);
  assert.equal((await send({ reason: 'boot', fw: '1.8.9' }, 'wrong')).status, 401);

  // On a low cell the board would refuse it, so it is not offered, and no offer is used up.
  assert.equal((await send({ reason: 'checkin', fw: '1.8.9', via: 'wifi', batt: { mv: 3500, pct: 12 } })).data.update, undefined);
  assert.equal((await store.get('wipe_seen')).offers, 3);
  assert.equal((await send({ reason: 'checkin', fw: '1.8.9', via: 'wifi', ext: true, batt: { mv: 3500, pct: 12 } })).data.update.v, '0.0.1', 'on USB power it takes it');

  // It fetches the image in parts; the end of it is noted.
  await store.set('fw_fetched', null); // left by the test above
  const part = (from, len) =>
    worker.fetch(new Request(`http://localhost/api/device/firmware?v=0.0.1&from=${from}&len=${len}`, { headers: { Authorization: 'Bearer device-secret' } }), env, ctx);
  assert.equal((await part(0, 16384)).status, 200);
  assert.equal(await store.get('fw_fetched'), null);
  assert.equal((await (await part(32768, 16384)).arrayBuffer()).byteLength, 40_000 - 32_768);
  assert.equal((await store.get('fw_fetched')).v, '0.0.1');

  // Not over and over, if it keeps coming back.
  for (let i = 0; i < WIPE_MAX_OFFERS; i++) await send({ reason: 'checkin', fw: '1.8.9', via: 'wifi' });
  const late = await send({ reason: 'checkin', fw: '1.8.9', via: 'wifi' });
  assert.equal(late.data.update, undefined);
  assert.equal((await store.get('wipe_seen')).offers, WIPE_MAX_OFFERS);
  assert.deepEqual(await kept(), before);

  // Another old version is an ordinary board, and so is this one once the program is withdrawn.
  wipe = null;
  const ordinary = await send({ reason: 'checkin', fw: '1.8.9', via: 'wifi' });
  assert.equal(ordinary.data.armed, true);
  assert.equal((await store.get('device')).fw, '1.8.9');
});
