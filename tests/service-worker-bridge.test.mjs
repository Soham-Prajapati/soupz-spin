import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function event() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    emit(...args) { return listeners.map((fn) => fn(...args)); },
  };
}

test('service worker pushes samples and relays native controls', async () => {
  const nativeMessages = [];
  const tabMessages = [];
  const createdTabs = [];
  const nativeOnMessage = event();
  const runtimeOnMessage = event();
  const tabsOnRemoved = event();
  const nativePort = {
    onMessage: nativeOnMessage,
    onDisconnect: event(),
    postMessage(message) { nativeMessages.push(message); },
  };

  globalThis.chrome = {
    runtime: {
      lastError: null,
      onInstalled: event(),
      onStartup: event(),
      onMessage: runtimeOnMessage,
      connectNative(name) {
        assert.equal(name, 'com.soupz.spin');
        return nativePort;
      },
      getManifest: () => ({ version: '0.4.0' }),
      getURL: (file) => `chrome-extension://test/${file}`,
    },
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async () => {},
      updateContentScripts: async () => {},
      executeScript: async () => {},
    },
    tabs: {
      onRemoved: tabsOnRemoved,
      query: async () => [],
      sendMessage: async (tabId, message) => { tabMessages.push({ tabId, message }); },
      create: async (options) => { createdTabs.push(options); return { id: 88 }; },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    action: { onClicked: event() },
    commands: { onCommand: event() },
    windows: {
      onRemoved: event(),
      create: async () => ({ id: 1 }),
      update: async () => {},
    },
    system: { display: { getInfo: async () => [{ isPrimary: true, workArea: { left: 0, top: 0, width: 800, height: 600 } }] } },
  };

  // This test exercises the synchronous bridge path; suppress the unrelated
  // delayed lyrics lookup that a real worker starts after a stable sample.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => delay === 500 ? 0 : realSetTimeout(fn, delay, ...args);
  try {
    await import(`${pathToFileURL(path.join(ROOT, 'background.js')).href}?test=${Date.now()}`);
    runtimeOnMessage.emit({
      type: 'now-playing',
      payload: {
        videoId: 'video-bridge',
        title: 'Message Flow',
        artist: 'Soupz',
        album: 'Tests',
        currentTime: 42,
        duration: 180,
        capturedAt: 1000,
        playbackRate: 1,
        paused: false,
      },
    }, { tab: { id: 17 } }, () => {});
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }

  assert.equal(nativeMessages[0].type, 'hello');
  const pushed = nativeMessages.find((message) => message.type === 'now-playing');
  assert.equal(pushed.payload.videoId, 'video-bridge');
  assert.equal(pushed.payload.currentTime, 42);

  nativeOnMessage.emit({ type: 'control', action: 'next' });
  assert.deepEqual(tabMessages.at(-1), {
    tabId: 17,
    message: { type: 'control', action: 'next', value: undefined },
  });

  const acceptedCount = tabMessages.length;
  nativeOnMessage.emit({ type: 'control', action: 'seek', value: 0 });
  nativeOnMessage.emit({ type: 'control', action: 'not-a-control' });
  assert.equal(tabMessages.length, acceptedCount, 'native controls are allowlisted in the worker');

  nativeOnMessage.emit({ type: 'control', action: 'open-wrapped' });
  assert.equal(createdTabs.at(-1).url, 'chrome-extension://test/wrapped.html');

  tabsOnRemoved.emit(17);
  assert.equal(nativeMessages.at(-1).type, 'idle');
  assert.equal(nativeMessages.at(-1).payload.title, 'Message Flow');
});
