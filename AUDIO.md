# Second Take audio

The demo uses two microphones from the same spoken performance. It removes three sections from one channel and retains that intact channel outside the website for scoring. The browser receives only the damaged track and the second microphone.

## Recording and license

[**CSTR VCTK Corpus 0.92**](https://doi.org/10.7488/ds/2645), Junichi Yamagishi, Christophe Veaux and Kirsten MacDonald. © 2019 Centre for Speech Technology Research, University of Edinburgh. The recordings and these edited excerpts use [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). See the [source license](https://datashare.ed.ac.uk/bitstreams/956a1688-0b59-428c-8a2f-10837433dde3/download). Retain this credit and describe further edits if you share the recordings. Each generated WAV includes its credit in a RIFF comment.

The University recorded the speech in a studio with a DPA 4035 and a Sennheiser MKH 800. Speaker p225 reads the Rainbow Passage. The demo joins utterances 006, 007 and 008 from each microphone, trims pauses, fades the clip edges and converts both channels from 48 kHz to 24 kHz mono PCM16. The recording is real. The damage and clock differences are controlled test conditions.

## What changed

- **Main mic** uses mic1 at 90% amplitude. Three digital dropouts replace 2.50 seconds of speech with zeroes. The timeline stays intact. The undamaged track is in `tests/fixtures/reference.wav`.
- **Backup** uses mic2 at 54% amplitude. Stretching it by 10,001/10,000 simulates +100 ppm of clock drift. Adding 11,536 samples at the beginning gives an effective offset near +480 ms after accounting for the original microphone spacing.
- **Ground truth** lives in `tests/fixtures/sample.json`. The test checks timing, silence detection, decoded levels, selective repair, and unchanged samples outside patch and crossfade intervals.

Run `node --test tests/audio.test.mjs` from the repository root. The engine estimated a +480.015 ms offset and +99.54 ppm of clock drift from 16 matched windows. The test compares the audio in each repaired interval with the original mic1 samples at the same times. It also checks that no repairs are suggested when using the undamaged recording.

| Gap on main mic | Duration | Normalized waveform correlation | RMS level change |
| --- | ---: | ---: | ---: |
| 1.42 to 2.12 s | 700 ms | 0.961 | +0.35 dB |
| 6.70 to 7.46 s | 760 ms | 0.959 | −0.10 dB |
| 12.79 to 13.83 s | 1,040 ms | 0.938 | −0.53 dB |

Correlation measures similarity between the two waveforms within the missing portion. These numbers describe this example only. Real microphones can capture different sounds and have different frequency responses. This test does not measure speech intelligibility, listener preference or recovery on arbitrary consumer recordings.

## Reproduction

The tests run on the included files without a download. To regenerate them, extract both mic1 and mic2 FLACs from the [original 0.92 archive](https://doi.org/10.7488/ds/2645), keeping the paths under `wav48_silence_trimmed/`. The demo needs only `p225/p225_006_mic1.flac` through `p225/p225_008_mic2.flac`, six files. With Python 3.12 in a virtual environment, run these commands from the repository root.

```sh
python -m pip install numpy==2.5.5 scipy==1.18.1 soundfile==0.14.0
python scripts/make_sample.py /path/to/wav48_silence_trimmed
node --test tests/audio.test.mjs
```

Use `--root /tmp/second-take-check` to generate a separate copy for comparison.

### Additional speakers

The optional checks use both microphones from p260 utterances 001 through 005 and p340 utterances 003 through 005. The second set changes the sign of the waveform to test polarity correction. The tests also pair recordings from different speakers who read some of the same text and require the engine to reject the mismatch.

```sh
export SECOND_TAKE_VALIDATION_DIR="$(mktemp -d)"
python scripts/make_sample.py /path/to/wav48_silence_trimmed --validation-dir "$SECOND_TAKE_VALIDATION_DIR"
node --test tests/audio.test.mjs
```

| Speaker | Rate | Offset introduced | Drift | Gaps detected | False positives on clean track |
| --- | ---: | ---: | ---: | ---: | ---: |
| p260 | 48 kHz | −320 ms | −120 ppm | 3 of 3 | 0 |
| p340 | 16 kHz | +1,234 ms | +220 ppm | 3 of 3 | 0 |

The estimated offset includes the original delay between microphones. The extra test recordings stay outside the repository.

### Fetch selected recordings only

If you prefer to avoid downloading the entire archive, install `remotezip==0.12.6` in the same Python environment. Run the snippet in a temporary directory. It reads the public archive index and downloads only the selected members. The demo needs only the first speaker.

```python
from pathlib import Path
from remotezip import RemoteZip

source = "https://datashare.ed.ac.uk/server/api/core/bitstreams/535f4286-e54c-4038-838c-a02285e32cb2/content"
speakers = {"p225": range(6, 9), "p260": range(1, 6), "p340": range(3, 6)}
with RemoteZip(source) as archive:
    for speaker, numbers in speakers.items():
        for number in numbers:
            for mic in (1, 2):
                path = f"wav48_silence_trimmed/{speaker}/{speaker}_{number:03}_mic{mic}.flac"
                target = Path(path)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(path))
```
