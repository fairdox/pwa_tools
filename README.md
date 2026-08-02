# Microphone BPM Detector PWA

A dependency-free JavaScript PWA that estimates tempo from microphone amplitude peaks or from a local audio recording.

## Run locally

Microphone access and service workers require a secure context. `localhost` is treated as secure.

From this folder:

```bash
python -m http.server 8080
```

Then open:

```text
http://localhost:8080
```

Do not open `index.html` directly with a `file://` URL.

## Deploy

Upload the folder to any HTTPS static host, such as GitHub Pages, Cloudflare Pages, Netlify, or your own HTTPS web server.

## Local recording test

Choose an audio file in the app, then press **Play and analyze recording**. The browser creates a temporary local object URL; the recording is not uploaded.

You can pause, seek, reset the average, and replay the recording with different sensitivity or BPM limits.

## Detection method

1. Read microphone samples through Web Audio `AnalyserNode`.
2. Calculate frame RMS amplitude.
3. Feed it into a fast-attack, slow-release envelope follower.
4. Detect a peak when the envelope crosses a high threshold.
5. Re-arm only after it falls below a lower threshold (hysteresis).
6. Reject peaks that are too close for the configured maximum BPM.
7. Convert accepted peak-to-peak intervals to instantaneous BPM.
8. Median-filter and average recent intervals for a steadier BPM.

## Limitations

This is an onset/peak estimator, not a full musical beat-tracking model. Echoes, subdivisions, speech, sustained notes, automatic microphone processing, or weak attacks may cause incorrect half-time or double-time readings.

## Fast guitar picking mode

Enable **Fast guitar picking mode** for alternate-picking practice from open low E through D-string fifth fret. It applies a 65–500 Hz filter and detects onsets from the difference between fast and slow amplitude envelopes. At 126 BPM, sixteenth notes should read about 504 notes/minute, 119 ms per note, and 126 BPM in the sixteenth-note tempo display.
