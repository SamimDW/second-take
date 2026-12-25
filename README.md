# Second Take

Recover missing words from a second microphone recording. Compare the two versions, choose individual repairs and export a mono WAV. Both files stay in your browser.

[Open Second Take](https://samimdawood.dev/assets/second-take/) · [Read the case study](https://samimdawood.dev/projects/second-take/)

<img src="web/preview.svg" width="780" alt="Three gaps on the main recording with repaired audio highlighted in orange">

## Run locally

Serve the `web/` directory from the repository root. No API keys, build or dependency installation is needed.

```sh
python3 -m http.server 4176 --bind 127.0.0.1 --directory web
```

Open [Second Take](http://127.0.0.1:4176/) in a current browser. Only files inside `web/` are needed for static hosting.

## Try it

The sample loads two simultaneous studio microphones from the [VCTK corpus](https://doi.org/10.7488/ds/2645). Choose **Compare** beside any repair to hear the damaged section and then the repaired one. Select a track name to listen to that track, or switch between Original and Repaired while playing. Use **Repeat** or press L to loop a track, an isolated gap or a comparison. A comparison alternates between the original and the repair. The three meters show the last 40 milliseconds of the recordings before volume adjustment. Use the switches to include or exclude individual patches. Export saves the repaired track as a mono PCM16 WAV.

**Open recordings** takes two files from the same performance. The main mic must have kept recording during each dropout. Try PCM WAV first. The browser handles other supported audio formats. Files must be 4 seconds to 5 minutes long, at most 60 MiB each. Half of the shorter track must overlap. The editor needs several seconds of distinctive shared speech.

## Repair a word and come back later

1. Seek to the start of a noisy or clipped word. Choose **Add repair**. Drag across the waveform, drag either edge or enter start and end times in seconds. The same speech must be present on the aligned backup.
2. Leave gain blank to match nearby speech or enter a value between −24 and +24 dB. Peak protection can lower this setting. A selection must be at least one millisecond and cannot overlap another repair, even one switched off.
3. Apply the edit and use **Compare** to hear it. Use the pencil to change the range or delete it. Use Undo and Redo for the last 100 edits, including switches. The keyboard shortcuts are Ctrl or Cmd with Z and Shift+Z.
4. **Save project** downloads a `.take` file. It includes both original recordings and the edit list. Keep this file private. **Open recordings** lets you reopen the project in one step. The sample uses a reference to the included audio. Export WAV renders the enabled edits without the project data.

The project loader validates a bounded JSON header, reads the embedded files as binary slices and reruns alignment. It checks the ranges against the new analysis and recalculates gain and fades. The same browser and decoder are recommended when reopening compressed formats.

When **Available offline** appears, you can reopen the app in this browser without a connection. The service worker caches a fixed set of public files under this app’s path. It prefers the network when connected. Clearing site data removes the offline copy.

If you change a file in the offline set, run `node tests/offline.test.mjs --update` before publishing. The test checks the release fingerprint and the list of client modules.

## Implementation

1. Decode to mono. PCM16 WAV input at the working rate uses a direct parser to keep unaffected mono samples bit-exact. Other codecs or rates go through Web Audio. Output uses the main WAV rate between 16 and 48 kHz, otherwise 48 kHz.
2. In a Web Worker, estimate an initial time offset from the speech envelope and refine local window matches using normalized correlation. Fit a linear relationship between the microphone clocks, discard weak or inconsistent matches and account for reversed polarity.
3. Search for digital silence lasting at least 80 ms with sound above the backup noise floor. Confirm local waveform agreement beside each patch so a different speaker later on the same file cannot pass solely on the strength of an earlier match. Estimate local gain from nearby speech, limit peaks and crossfade both edges over up to 12 ms. The same engine handles the sample and user recordings.
4. Use a fixed-size Rust WebAssembly buffer to compute display peaks and stream the rendered samples into a WAV file in blocks. The timeline uses Canvas and Web Audio. Disabling an edit restores the original samples across the patch and both fades.

The Linear-inspired interface uses Inter, IBM Plex Mono and Lucide icons with license files in the web directory.

## What to expect

Automatic detection targets short digital dropouts. You can replace clipping or noise manually if the backup is clearer. The editor cannot recreate missing speech without a backup or undo a cut that removed time. Long periods of silence, heavy reverberation, differently edited timelines and very different microphone placements can prevent a reliable match. Listen before exporting.

See [the audio credits, test results and fixture instructions](AUDIO.md). The sample uses real speech with controlled mutes, level and timing changes. Only the test suite has the intact main track.

## Checks and regeneration

Run `node --test tests/*.test.mjs` with Node.js 22 or newer. To rebuild the audio helpers as well, install Rust and the `wasm32-unknown-unknown` target with rustup, then run the following from the repository root. The checked-in WASM works without a Rust toolchain on the client.

```sh
mkdir -p target
rustc --edition 2021 --test src/pcm.rs -o target/pcm-test
target/pcm-test
rustc --edition 2021 --crate-type cdylib --target wasm32-unknown-unknown -O -C panic=abort -C strip=symbols src/pcm.rs -o web/pcm.wasm
node --test tests/*.test.mjs
node scripts/preview.mjs
```

The optional extra speaker checks use `SECOND_TAKE_VALIDATION_DIR` as described in [AUDIO.md](AUDIO.md).
