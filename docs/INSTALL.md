# Install Soupz Spin (Chrome, Arc, and SwiftBar)

Spin is an unpacked Chromium extension with a native-messaging host. There is no local server. The browser launches `native/spin-host.mjs`, which writes the current state to `~/Music/SoupzSpin/now-playing.json`; SwiftBar reads that file and writes commands back through `command.json`.

## Requirements

- macOS
- Node.js on the command line
- Chrome and/or Arc
- SwiftBar, with a plugin directory selected

## 1. Install the bridge

From the repository root:

```sh
./native/install.sh
```

The installer is idempotent. Re-running it updates the generated launcher, writes the same native-host manifest to every installed supported Chromium browser—including both Chrome and Arc—and refreshes the SwiftBar plugin from the canonical in-repo `native/spin.5s.mjs` source.

It never deletes `~/Music/SoupzSpin`, so listening state survives reinstalling.

## 2. Load the unpacked extension

Use the same repository folder in each browser:

- Chrome: open `chrome://extensions`
- Arc: open `arc://extensions`

Enable Developer mode, choose **Load unpacked**, and select the Spin repository root.

An unpacked ID is normally derived from that absolute folder and is therefore the same in Chrome and Arc. If either browser shows another ID, rerun the installer. The option can be repeated when the browsers differ:

```sh
./native/install.sh --extension-id CHROME_ID --extension-id ARC_ID
```

Then fully quit and reopen the affected browser so it reloads its native-host registration.

## 3. Enable SwiftBar

In SwiftBar Preferences, enable `spin.5s.mjs`, then choose **Refresh All**. Never edit the deployed plugin directly: update `native/spin.5s.mjs` and rerun the installer.

The five-second SwiftBar mode is intentional. A streamable plugin would keep a long-lived process in the menu-bar path and duplicate the native host’s lifecycle work. Spin instead stores a timestamped sample and extrapolates elapsed time when each menu is drawn, so the elapsed/total line is current without a continuously running plugin. Five seconds is a good balance between title/context freshness and negligible overhead.

## 4. Verify end to end

Play a track in the browser and run:

```sh
npm test
./native/install.sh --check
```

`--check` must report:

- an executable generated launcher;
- a valid manifest for every installed supported browser, including Chrome and Arc when their profiles exist;
- every requested extension ID in every manifest;
- the `nativeMessaging` extension permission;
- a readable now-playing state file; and
- an executable SwiftBar plugin.

In the SwiftBar dropdown, verify:

1. elapsed/total and the progress bar move while playing;
2. backward, play/pause, and forward rows show SF Symbols;
3. the current lyric line is brighter than its two lines of context on either side;
4. clicking play/pause changes Arc or Chrome playback through the command drop-box; and
5. paused, disconnected, stale, and nothing-playing states are explicit.

## Display controls

- `Option-Shift-S`: open the fullscreen display
- `[` / `]`: nudge lyric timing by −/+500 ms for the current track; the value persists per track
- `Aa`: show or hide transliteration
- image/lyrics button: cycle lyrics, artwork, and split layouts
- Now / History / Wrapped: crossfade between extension scenes

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Native host not found | Rerun `./native/install.sh`, confirm the browser’s ID, then fully restart that browser. |
| Arc plays but no state updates | Confirm `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/com.soupz.spin.json` exists and allows Arc’s extension ID. |
| SwiftBar is blank | Enable `spin.5s.mjs`, confirm SwiftBar’s plugin directory, and Refresh All. |
| Last track says disconnected | Expected after the browser/native port closes; play something to reconnect. |
| Lyrics look consistently early or late | Use `[` / `]`; the per-track offset is stored locally. |

## Uninstall

```sh
./native/install.sh --uninstall
```

This removes generated browser manifests, the generated launcher, and deployed SwiftBar copies. It deliberately leaves `~/Music/SoupzSpin` alone.
