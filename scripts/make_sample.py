"""Build a dual-microphone recording fixture from the original VCTK 0.92 FLACs.

See AUDIO.md for provenance, attribution, licensing and reproduction steps.
"""

import argparse
import json
import struct
import wave
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parents[1]
RATE = 24000
SEGMENTS = [(0.63, 6.20), (7.89, 12.10), (13.50, 20.45)]
GAPS = [(1.42, 2.12), (6.70, 7.46), (12.79, 13.83)]


def read_mic(folder, mic, numbers):
    clips = []
    for number in numbers:
        clip, rate = sf.read(folder / f"{folder.name}_{number:03}_mic{mic}.flac")
        if rate != 48000 or clip.ndim != 1:
            raise ValueError("Expected original 48 kHz mono FLACs from VCTK 0.92.")
        clips.append(clip)
    return np.concatenate(clips)


def load(folder, mic):
    rate = 48000
    joined = read_mic(folder, mic, (6, 7, 8))
    if len(joined) != 981764:
        raise ValueError("Check the source release and the three recording lengths.")
    parts = []
    for start, end in SEGMENTS:
        audio = joined[round(start * rate) : round(end * rate)].copy()
        fade = np.linspace(0, 1, round(0.005 * rate))
        audio[: len(fade)] *= fade
        audio[-len(fade) :] *= fade[::-1]
        parts.append(audio)
    return resample_poly(np.concatenate(parts), 1, 2)


def wav(path, audio, rate=RATE):
    pcm = np.rint(audio * 32768)
    if pcm.min() < -32768 or pcm.max() > 32767:
        raise ValueError(f"Clipping in {path}")
    with wave.open(str(path), "wb") as file:
        file.setparams((1, 2, rate, len(audio), "NONE", "not compressed"))
        file.writeframes(pcm.astype("<i2").tobytes())

    # Keep the license with the audio even when a single WAV is downloaded.
    speaker = path.stem.split("_")[0] if "_" in path.stem else "p225"
    edit = "Joined and leveled speech"
    if speaker == "p225":
        edit += ", trimmed and resampled"
    if path.stem.endswith("primary"):
        edit += ", simulated dropouts"
    elif path.stem.endswith("backup"):
        edit += ", simulated offset and drift"
    credit = (
        f"CSTR VCTK Corpus 0.92, {speaker}. (c) 2019 University of Edinburgh, CSTR. "
        "Junichi Yamagishi, Christophe Veaux and Kirsten MacDonald. "
        "https://doi.org/10.7488/ds/2645 CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ "
        f"{edit}.\0"
    ).encode("ascii")
    info = b"INFOICMT" + struct.pack("<I", len(credit)) + credit
    with path.open("r+b") as file:
        file.seek(0, 2)
        file.write(b"LIST" + struct.pack("<I", len(info) + len(info) % 2) + info)
        if len(info) % 2:
            file.write(b"\0")
        size = file.tell()
        file.seek(4)
        file.write(struct.pack("<I", size - 8))


def damaged(reference, rate, gaps):
    primary = reference.copy()
    for start, end in gaps:
        primary[round(start * rate) : round(end * rate)] = 0
    return primary


def build(folder, root):
    sample = root / "web/sample"
    fixtures = root / "tests/fixtures"
    sample.mkdir(exist_ok=True, parents=True)
    fixtures.mkdir(exist_ok=True, parents=True)

    reference = load(folder, 1) * 0.9
    primary = damaged(reference, RATE, GAPS)

    # The second microphone leads by about 32 samples at 48 kHz.
    # Add 16 output frames to keep the measured offset close to 480 ms.
    lead = round(0.48 * RATE) + 16
    backup = np.pad(resample_poly(load(folder, 2) * 0.54, 10001, 10000), (lead, 0))
    wav(sample / "primary.wav", primary)
    wav(sample / "backup.wav", backup)
    wav(fixtures / "reference.wav", reference)
    truth = {
        "sampleRate": RATE,
        "duration": len(primary) / RATE,
        "offset": 0.48,
        "paddingSamples": lead,
        "driftPpm": 100,
        "gaps": [{"start": a, "end": b} for a, b in GAPS],
    }
    (fixtures / "sample.json").write_text(json.dumps(truth, indent=2) + "\n")


def extra_validation(folder, output):
    """Use other speakers without distributing more samples in the web app."""
    cases = [
        ("p260", range(1, 6), 48000, -0.32, -120, 1 / 3, (6.95, 13.58, 18.81)),
        ("p340", range(3, 6), 16000, 1.234, 220, -0.4, (3.10, 7.63, 13.66)),
    ]
    output.mkdir(parents=True, exist_ok=True)
    for name, numbers, rate, offset, drift, level, starts in cases:
        reference, backup = [
            resample_poly(read_mic(folder / name, mic, numbers), rate, 48000) * 0.87
            for mic in (1, 2)
        ]
        backup = resample_poly(backup, 1000000 + drift, 1000000) * level
        lead = round(rate * offset)
        backup = np.pad(backup, (lead, 0)) if lead > 0 else backup[-lead:]
        gaps = [(s, round(s + 0.67, 2)) for s in starts]
        primary = damaged(reference, rate, gaps)
        wav(output / f"{name}_reference.wav", reference, rate)
        wav(output / f"{name}_primary.wav", primary, rate)
        wav(output / f"{name}_backup.wav", backup, rate)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "folder", type=Path, help="VCTK wav48_silence_trimmed directory"
    )
    targets = parser.add_mutually_exclusive_group()
    targets.add_argument(
        "--root", type=Path, default=ROOT, help="Alternate build directory"
    )
    targets.add_argument(
        "--validation-dir",
        type=Path,
        help="Only generate the additional test fixtures here",
    )
    args = parser.parse_args()
    if args.validation_dir:
        extra_validation(args.folder, args.validation_dir)
    else:
        build(args.folder / "p225", args.root)
