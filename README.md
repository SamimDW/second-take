# Second Take

A microphone cuts out mid-sentence. A backup recorder caught the missing words, but it started late and its clock runs at a different speed. Second Take aligns the two recordings in your browser, finds silent gaps and lets you audition each repair before exporting a WAV.

[Try the audio editor](https://samimdawood.dev/assets/second-take/) · [Read the case study](https://samimdawood.dev/projects/second-take/) · [Inspect the signal processing](web/engine.mjs)

[![The main mic, backup and repaired waveforms with three dropout intervals marked in orange](web/preview.svg)](https://samimdawood.dev/assets/second-take/)

## Hear a repair

1. Open the sample and select the headphones beside the first gap at **1.42 seconds**. You’ll hear the damaged section followed by the patch. Press **L** to repeat the comparison.
2. Switch between **Original** and **Repaired** during playback. Select **Backup** on the timeline to hear the other microphone. Turn individual repairs off to check the edit boundaries.
3. Choose **Export WAV** to render a mono PCM16 file. The editor exports the enabled repairs regardless of which track you are monitoring.

## How close is the repair?

The [sample](AUDIO.md) uses two studio microphones recording the same 16.73 seconds of speech. A preparation script mutes three sections of the main track and introduces a timing offset and clock drift on the backup. The editor receives the damaged main track and backup. A [separate test](tests/audio.test.mjs) compares its output to the intact main recording.

| Check | Result on the bundled sample |
| --- | --- |
| Alignment from 16 matched windows | +480.015 ms offset and +99.54 ppm clock drift |
| Dropout detection | 3 of 3 gaps found, covering 2.50 seconds |
| Waveform correlation against the intact main track | 0.961, 0.959 and 0.938 across the three gaps |
| RMS level difference inside the repairs | At most 0.53 dB in magnitude |
| Undamaged control | No repairs suggested |

The test also verifies that samples outside the repair and fade regions stay unchanged. Correlation measures waveform similarity. Different microphones capture different sound, so listen to the result before keeping a patch. [See individual measurements, recording credits and fixture generation](AUDIO.md).

## Run locally

From the repository root, serve the included `web/` directory with Python 3. The compiled WebAssembly module and sample audio ship with the app.

```sh
python3 -m http.server 4176 --bind 127.0.0.1 --directory web
```

Open [localhost on port 4176](http://127.0.0.1:4176/) in a browser with Web Audio and WebAssembly. On Windows use `py` in place of `python3`. Static hosting needs only `web/` and HTTPS for offline use.

## Use your own recordings

**Inputs.** Open two recordings of the same performance. Each file must be 4 seconds to 5 minutes long and at most 60 MiB. At least half of the shorter track must overlap. PCM WAV is the most predictable input. Other formats depend on your browser's decoder.

**When it works.** The main recorder must keep its timeline while the sound drops out. The backup must contain the missing speech. Automatic detection targets digital silence. Missing time, unrelated takes, long silences and strong reverberation can prevent a reliable match.

**Manual editing.** For clipping or noise, select **Add repair** and drag across the waveform. Fine-tune the endpoints or enter times in seconds. Leave gain blank to match nearby speech or set it between −24 and +24 dB. Peak protection can reduce gain. Repairs must last at least one millisecond and cannot overlap, even if disabled. Undo and redo cover the last 100 edits.

**Privacy and saving.** Processing stays in your browser. **Save project** creates a `.take` file containing both source recordings and your edits. Keep it private. Sample projects reference the bundled files instead. Reopen a project through **Open → Open a saved project**. The editor reruns alignment and recalculates fades and gain. Use the same browser for compressed files when possible.

Once **Available offline** appears, you can reopen the app without a connection. The [service worker](web/offline.js) caches public app files and sample audio. Your own recordings stay out of that cache.

## Inside the editor

| Stage | Implementation |
| --- | --- |
| Decode | [Audio I/O](web/audio.mjs) reads PCM16 WAV samples directly at the working rate. Other inputs go through Web Audio. Output uses the main WAV rate from 16 to 48 kHz, otherwise 48 kHz. |
| Align | A [Web Worker](web/process.mjs) runs the [alignment engine](web/engine.mjs). It compares speech envelopes, refines matches with normalized correlation, rejects inconsistent windows and fits a linear clock model. It also checks for reversed polarity. |
| Repair | The engine searches for at least 80 ms of digital silence, checks for usable backup audio and compares the surrounding speech. It matches local gain, limits peaks and crossfades each edge over up to 12 ms. |
| Edit | The [editor](web/editor.mjs) keeps a history of [patch ranges, gain and enabled state](web/edits.mjs). The [project loader](web/project.mjs) validates saved edits against a fresh analysis and reads embedded recordings as binary slices. |
| Render | [Rust compiled to WebAssembly](src/pcm.rs) computes waveform peaks and encodes PCM in blocks through a fixed-size buffer. [Canvas](web/timeline.mjs) renders the tracks. |

## Test and rebuild

Run the [browser module tests](tests/) with Node.js 22 or newer. They use the included audio and WebAssembly and need no network access.

```sh
node --test tests/*.test.mjs
```

The suite checks alignment, selective repair, rejected inputs, edit history, project round trips, playback, PCM encoding and the offline cache. [Additional speaker tests](AUDIO.md#additional-speakers) run when `SECOND_TAKE_VALIDATION_DIR` points to generated fixtures.

<details>
<summary>Test the Rust helpers and regenerate the browser assets</summary>

Install Rust with rustup. From a POSIX shell at the repository root, run the following commands.

```sh
mkdir -p target
rustc --edition 2021 --test src/pcm.rs -o target/pcm-test
target/pcm-test
rustup target add wasm32-unknown-unknown
rustc --edition 2021 --crate-type cdylib --target wasm32-unknown-unknown -O -C panic=abort -C strip=symbols src/pcm.rs -o web/pcm.wasm
node scripts/preview.mjs
node tests/offline.test.mjs --update
node --test tests/*.test.mjs
```

Keep LF line endings in `web/`. The offline test checks the exact bytes of cached files. After changing any of them, update the fingerprint with `node tests/offline.test.mjs --update` and rerun the suite before publishing.

</details>

## Credits

The edited sample comes from [CSTR VCTK Corpus 0.92](https://doi.org/10.7488/ds/2645) by Junichi Yamagishi, Christophe Veaux and Kirsten MacDonald, University of Edinburgh. The [recordings and modifications](AUDIO.md#recording-and-license) use [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Keep the recording credit when sharing the sample.

The interface uses [Inter](web/inter-license.txt), [IBM Plex Mono](web/mono-license.txt) and [Lucide](web/lucide-license.txt).
