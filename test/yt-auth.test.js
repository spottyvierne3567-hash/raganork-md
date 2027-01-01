'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _createAuthStore } = require('../plugins/utils/yt-auth');

function makeStorage({ initial = null, ready = true } = {}) {
  const state = {
    record: initial ? { data: structuredClone(initial) } : null,
    calls: [],
    failGet: null,
    failSet: null,
    failDelete: null,
  };

  const storage = {
    get isReady() {
      return ready;
    },
    records: {
      async get(command, key) {
        state.calls.push(['get', command, key]);
        if (state.failGet) throw state.failGet;
        return state.record;
      },
      async set(command, key, data) {
        state.calls.push(['set', command, key]);
        if (state.failSet) throw state.failSet;
        state.record = { data: structuredClone(data) };
      },
      async delete(command, key) {
        state.calls.push(['delete', command, key]);
        if (state.failDelete) throw state.failDelete;
        state.record = null;
      },
    },
  };

  return { storage, state };
}

const credentials = {
  access_token: 'test-access-token',
  refresh_token: 'test-refresh-token',
  expiry_date: 1893456000000,
};

test('loads credentials from the global youtube-auth Neon record', async () => {
  const { storage, state } = makeStorage({ initial: credentials });
  const auth = _createAuthStore(storage);

  assert.deepEqual(await auth.getCredentials(), credentials);
  assert.deepEqual(state.calls, [['get', 'youtube-auth', 'tv_oauth']]);
});

test('saves credentials to Neon before exposing them in the cache', async () => {
  const { storage, state } = makeStorage();
  const auth = _createAuthStore(storage);
  let notified;
  auth.onCredentialsChange((value) => { notified = value; });

  await auth.saveCredentials(credentials);

  assert.deepEqual(state.record.data, credentials);
  assert.deepEqual(await auth.getCredentials(), credentials);
  assert.deepEqual(notified, credentials);
  assert.deepEqual(state.calls, [['set', 'youtube-auth', 'tv_oauth']]);
});

test('restores saved credentials in a fresh auth store after a restart', async () => {
  const { storage, state } = makeStorage();
  const beforeRestart = _createAuthStore(storage);

  await beforeRestart.saveCredentials(credentials);

  // A new store instance has an empty in-memory cache, like a fresh bot process.
  const afterRestart = _createAuthStore(storage);
  assert.deepEqual(await afterRestart.getCredentials(), credentials);
  assert.deepEqual(state.calls, [
    ['set', 'youtube-auth', 'tv_oauth'],
    ['get', 'youtube-auth', 'tv_oauth'],
  ]);
});

test('does not cache a Neon read failure as an unauthenticated result', async () => {
  const { storage, state } = makeStorage({ initial: credentials });
  state.failGet = new Error('temporary Neon outage');
  const auth = _createAuthStore(storage);

  await assert.rejects(auth.getCredentials(), (error) => {
    assert.equal(error.code, 'YT_AUTH_STORAGE_UNAVAILABLE');
    assert.match(error.message, /temporary Neon outage/);
    return true;
  });

  state.failGet = null;
  assert.deepEqual(await auth.getCredentials(), credentials);
  assert.equal(state.calls.filter(([op]) => op === 'get').length, 2);
});

test('does not report a failed Neon write as a saved login', async () => {
  const { storage, state } = makeStorage();
  state.failSet = new Error('write rejected');
  const auth = _createAuthStore(storage);

  await assert.rejects(auth.saveCredentials(credentials), (error) => {
    assert.equal(error.code, 'YT_AUTH_STORAGE_UNAVAILABLE');
    assert.match(error.message, /write rejected/);
    return true;
  });

  state.failSet = null;
  assert.equal(await auth.getCredentials(), null);
  assert.equal(state.record, null);
});

test('keeps the cached login when Neon cannot confirm logout', async () => {
  const { storage, state } = makeStorage();
  const auth = _createAuthStore(storage);
  await auth.saveCredentials(credentials);
  state.failDelete = new Error('delete rejected');

  await assert.rejects(auth.logout(), (error) => {
    assert.equal(error.code, 'YT_AUTH_STORAGE_UNAVAILABLE');
    assert.match(error.message, /delete rejected/);
    return true;
  });
  assert.deepEqual(await auth.getCredentials(), credentials);

  state.failDelete = null;
  await auth.logout();
  assert.equal(await auth.getCredentials(), null);
  assert.equal(state.record, null);
});

test('refuses to read or write when the shared Neon storage is not ready', async () => {
  const { storage } = makeStorage({ ready: false });
  const auth = _createAuthStore(storage);

  await assert.rejects(auth.getCredentials(), { code: 'YT_AUTH_STORAGE_UNAVAILABLE' });
  await assert.rejects(auth.saveCredentials(credentials), { code: 'YT_AUTH_STORAGE_UNAVAILABLE' });
});
