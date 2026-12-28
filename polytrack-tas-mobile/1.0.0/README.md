# PolyTrack TAS Mobile — PML mod for Android

Port of [polytrack-tas](https://github.com/wjairplane/polytrack-tas) (wjairplane) + [PolyTrack TAS Slow-Motion Controller](https://greasyfork.org/en/scripts/600092-polytrack-tas-slow-motion-controller) (spade14) to **PolyModLoader (PML) on Android**.

## Features

| Feature | Description |
|---------|-------------|
| **Slow motion** | 1×, 0.5×, 0.25×, 0.1×, 0.05× — patches `performance.now()` inside the physics worker so the whole race runs in slow motion while your key presses still land on the exact frame you press them |
| **Frame-exact TAS playback** | Applies recorded W/A/S/D inputs on exact 1 ms physics frames, just like the desktop TAS |
| **Wait for me** | Pauses at each ghost key change until your keys match, then applies your press on that frame — perfect for reproducing leaderboard runs |
| **Ghost overlay** | On-screen display showing which keys the ghost holds (W/A/S/D light up), a timeline of the next second, and the next key change with countdown |
| **Leaderboard integration** | Loads top-50 runs from `vps.kodub.com/v6` for any track and lets you pick one to follow |

## Installation on Android

### Prerequisites

1. **PolyTrack installed** on your Android device (v0.6.3)
2. **PML (PolyModLoader) for Android** installed
   - Source: https://github.com/polytrackmods/PML-Mobile (folder `android/`)
   - Build with Gradle or download a prebuilt APK if available
3. **This mod** — copy the `polytrack-tas-mobile/` folder to your device

### Install the mod

PML loads mods from a mods folder. The exact path depends on your PML Android build, but typically:

```
/storage/emulated/0/Android/data/com.kodub.polytrack/files/PML/mods/
```

1. Copy `polytrack-tas-mobile/` into the `mods/` folder above
2. Launch PolyTrack with PML loaded
3. Open the PML mod menu (usually accessible from the main menu or via a PML overlay button)
4. Enable "PolyTrack TAS Mobile"
5. Configure speed and "Wait for me" in the mod settings

## Usage

### Slow motion

Use the speed buttons in the on-screen panel (bottom left) or the PML settings menu to set the game speed. The physics clock slows down, so the race runs in slow motion but your inputs still land on exact frames.

### TAS playback

1. Load a track in PolyTrack
2. Select a TAS schedule (inputs) — either from a recorded replay or a leaderboard run
3. Press W to start the race; the TAS takes over and drives on exact 1 ms frames
4. Real key presses are ignored by the car while TAS is active

### Wait for me

1. Load a leaderboard run (the overlay shows its name and time)
2. Enable "Wait for me"
3. The race pauses at each ghost key change until your W/A/S/D keys match the ghost's
4. Press the matching key; it lands on that exact frame
5. Release when the ghost releases; follow the whole run to reproduce it exactly

## File structure

```
polytrack-tas-mobile/
├── manifest.json    # PML mod metadata
├── main.js          # Mod logic (sim worker mixins, overlay UI, settings)
└── README.md        # This file
```

## How it works (technical)

The mod uses PML's `registerSimWorkerMixin` to patch `simulation_worker.bundle.js` at runtime:

1. **Slow-motion clock** — replaces `performance.now()` inside the worker so the physics clock advances at `speed ×` real time
2. **TAS injection** — before the game reads `t.userControls`, the mod injects scheduled inputs from `__tasMobileSched`, clearing real inputs so only the schedule drives the car
3. **Wait for me** — the main simulation loop calls `__tasMobileWaitAll(e)` each frame; if the ghost changes a key at the current frame and the player's keys don't match, the loop pauses (`o = 0; break`)

## Compatibility

- PolyTrack 0.6.3
- PML (PolyModLoader) for Android
- ARM64 / ARMv7 Android devices

## Credits

- [wjairplane](https://github.com/wjairplane/polytrack-tas) — original TAS concept and worker-patching technique
- [spade14](https://greasyfork.org/en/scripts/600092-polytrack-tas-slow-motion-controller) — slow motion + wait-for-me + ghost overlay
- [polytrackmods/PolyModLoader](https://github.com/polytrackmods/PolyModLoader) — PML mod loader API

## License

GPL-3.0 (same as PolyModLoader). The polytrack-tas port is provided as-is.
