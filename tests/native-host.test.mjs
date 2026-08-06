import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = path.join(ROOT, 'native', 'spin-host.mjs');
const SWIFTBAR = path.join(ROOT, 'native', 'spin.5s.mjs');

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

async function waitFor(check, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${message}`);
}

test('native host frames messages, updates state, and returns commands', async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-host-test-'));
  const dataDir = path.join(tempHome, 'Music', 'SoupzSpin');
  const stateFile = path.join(dataDir, 'now-playing.json');
  const commandFile = path.join(dataDir, 'command.json');
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, HOME: tempHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  const messages = [];
  let stdout = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    stdout = Buffer.concat([stdout, chunk]);
    while (stdout.length >= 4) {
      const length = stdout.readUInt32LE(0);
      if (stdout.length < 4 + length) break;
      messages.push(JSON.parse(stdout.subarray(4, 4 + length).toString('utf8')));
      stdout = stdout.subarray(4 + length);
    }
  });

  // Deliberately fragment the first message across writes: native messaging
  // does not preserve message boundaries at the stream layer.
  const hello = frame({ type: 'hello', version: 'test' });
  child.stdin.write(hello.subarray(0, 2));
  child.stdin.write(hello.subarray(2));
  const helloReply = await waitFor(() => messages.find((m) => m.type === 'hello'), 'hello reply');
  assert.equal(helloReply.ok, true);

  const sample = {
    type: 'now-playing',
    payload: {
      videoId: 'video-1',
      title: 'Bridge Song',
      artist: 'Soupz',
      album: 'Spin Tests',
      currentTime: 12.5,
      duration: 200,
      playbackRate: 1.25,
      capturedAt: 123456,
      paused: false,
      // Page messages are not authenticatable; the native host must never
      // turn a forged URL into a privileged localhost fetch.
      artUrl: 'http://127.0.0.1:65535/private-art',
      lyricsSource: 'unison',
      lyricsPrecision: 'word',
      lyricsConfidence: 'high',
      lyricContext: [
        { text: 'Line minus two', current: false },
        { text: 'Line before', current: false },
        { text: 'Current lyric', current: true },
        { text: 'Line after', current: false },
        { text: 'Line plus two', current: false },
      ],
    },
  };
  child.stdin.write(frame(sample));
  const playing = await waitFor(() => {
    try {
      const value = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return value.title === 'Bridge Song' && value.connected ? value : null;
    } catch {
      return null;
    }
  }, 'playing state file');
  assert.equal(playing.currentTime, 12.5);
  assert.equal(playing.playbackRate, 1.25);
  assert.equal(playing.lyricsPrecision, 'word');
  assert.equal(playing.lyricsConfidence, 'high');
  assert.equal(playing.lyricContext.find((line) => line.current).text, 'Current lyric');
  assert.equal(playing.artUrl, null);

  const menu = execFileSync(process.execPath, [SWIFTBAR], {
    env: { ...process.env, HOME: tempHome },
    encoding: 'utf8',
  });
  assert.match(menu, /Bridge Song/);
  assert.match(menu, /Open Spin Wrapped/);
  assert.match(menu, /sfimage=backward\.fill/);
  assert.match(menu, /sfimage=playpause\.fill/);
  assert.match(menu, /sfimage=forward\.fill/);
  assert.match(menu, /Current lyric/);
  assert.match(menu, /length=34 trim=true/);

  const tmpCommand = `${commandFile}.test.tmp`;
  fs.writeFileSync(tmpCommand, JSON.stringify({ action: 'next', at: Date.now() }));
  fs.renameSync(tmpCommand, commandFile);
  const control = await waitFor(() => messages.find((m) => m.type === 'control'), 'control reply');
  assert.deepEqual({ type: control.type, action: control.action }, { type: 'control', action: 'next' });

  child.stdin.write(frame({ type: 'idle', payload: sample.payload }));
  const idle = await waitFor(() => {
    try {
      const value = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return value.connected === false ? value : null;
    } catch {
      return null;
    }
  }, 'idle state file');
  assert.equal(idle.playing, false);
  assert.equal(idle.paused, true);
  assert.equal(idle.title, 'Bridge Song');

  child.stdin.end();
  await waitFor(() => child.exitCode !== null, 'host exit');
  const disconnected = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.playing, false);
  assert.equal(disconnected.paused, true);
});

test('native host marks playback inactive when Chrome terminates its port', async (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-host-signal-test-'));
  const stateFile = path.join(tempHome, 'Music', 'SoupzSpin', 'now-playing.json');
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, HOME: tempHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  child.stdin.write(frame({
    type: 'now-playing',
    payload: { title: 'Signal Song', paused: false, currentTime: 3, duration: 120 },
  }));
  await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')).playing; } catch { return false; }
  }, 'playing state before termination');

  child.kill('SIGTERM');
  await waitFor(() => child.exitCode !== null, 'host signal exit');
  const stopped = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(stopped.connected, false);
  assert.equal(stopped.playing, false);
  assert.equal(stopped.paused, true);
});
