import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

test('extension package is loadable and names the complete bridge surface', () => {
  const manifest = readJson('manifest.json');
  assert.equal(manifest.name, 'Soupz Spin');
  assert.equal(manifest.version, readJson('package.json').version);
  assert.equal(manifest.background.type, 'module');
  assert.ok(manifest.permissions.includes('nativeMessaging'));

  const required = new Set([
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap((entry) => entry.js || []),
    ...manifest.web_accessible_resources.flatMap((entry) => entry.resources || []),
    'bridge.js',
    'display-state.js',
    'display.html',
    'wrapped.html',
    'native/com.soupz.spin.json',
    'native/spin-host.mjs',
    'native/spin.5s.mjs',
    'native/install.sh',
  ]);
  for (const file of required) {
    assert.equal(fs.existsSync(path.join(ROOT, file)), true, `${file} must ship`);
  }
});

test('native host manifest is strict and installer is directly executable', () => {
  const nativeManifest = readJson('native/com.soupz.spin.json');
  assert.equal(nativeManifest.name, 'com.soupz.spin');
  assert.equal(nativeManifest.type, 'stdio');
  assert.deepEqual(nativeManifest.allowed_origins, ['chrome-extension://__EXTENSION_ID__/']);
  assert.equal(fs.statSync(path.join(ROOT, 'native/install.sh')).mode & 0o111, 0o111);
});

test('installer is idempotent across Chrome and Arc profiles', (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-install-test-'));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tempHome, 'Library/Application Support/Google/Chrome'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, 'Library/Application Support/Arc/User Data'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, 'SwiftBarPlugins'), { recursive: true });

  const installer = path.join(ROOT, 'native', 'install.sh');
  const env = { ...process.env, HOME: tempHome };
  execFileSync(installer, [], { env, stdio: 'pipe' });
  const chromeManifest = path.join(tempHome, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.soupz.spin.json');
  const arcManifest = path.join(tempHome, 'Library/Application Support/Arc/User Data/NativeMessagingHosts/com.soupz.spin.json');
  const firstChrome = fs.readFileSync(chromeManifest, 'utf8');
  const firstArc = fs.readFileSync(arcManifest, 'utf8');

  execFileSync(installer, [], { env, stdio: 'pipe' });
  assert.equal(fs.readFileSync(chromeManifest, 'utf8'), firstChrome);
  assert.equal(fs.readFileSync(arcManifest, 'utf8'), firstArc);
  assert.equal(fs.existsSync(path.join(tempHome, 'SwiftBarPlugins/spin.5s.mjs')), true);
});
