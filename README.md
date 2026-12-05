# Romani Speech-to-Text

A small educational app for transcribing Carpathian Romani recordings with
Meta's pretrained `facebook/mms-1b-all` ASR model and the
`rmc-script_latin` language adapter. Microphone audio is streamed for provisional
transcription while recording; the completed recording is submitted once more
when recording stops to produce the final transcript. Audio is not retained after
processing.

## Requirements

- Python 3.12
- Node.js and npm
- Several gigabytes of free disk space for the model download
- Enough memory for a 1-billion-parameter model and inference; a GPU is
  recommended for faster transcription

The backend accepts live audio as mono 16 kHz PCM over a WebSocket. The browser
keeps a temporary compressed recording for the final transcription request. The
backend also uses FFmpeg to decode that recording and convert it to mono 16 kHz
PCM. `imageio-ffmpeg` supplies a bundled FFmpeg binary when a system FFmpeg is
not available.

## Development

Create the Python environment before installing backend packages:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r backend\requirements-dev.txt
```

In another terminal:

```powershell
Set-Location frontend
npm install
npm run dev
```

Start the backend from the project root:

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.app.main:app --reload --host 0.0.0.0 --port 8000
```

The first backend startup downloads the model from Hugging Face and loads it
once for that process. Live transcription processes each new 4-second audio
chunk with 1 second of preceding audio for context, so live text accumulates
instead of re-decoding and replacing a rolling window. These are starting
values; updates still depend on model inference time, and the final full-recording
transcription may correct the provisional live text.

Set `CORS_ORIGINS` to a comma-separated list of trusted frontend origins when
deploying. The WebSocket endpoint checks the browser's `Origin` against the
same list. Capacitor Android uses the `https://localhost` origin by default, so
include it in `CORS_ORIGINS` when building the Android app. Set `VITE_API_URL`
to the backend URL when building the frontend for a non-local deployment. Set
`VITE_API_TIMEOUT_MS` to adjust how long the browser waits for the final
inference request; the default is five minutes.

Microphone access requires HTTPS in deployed browsers; localhost is allowed
for development. Audio is sent to the configured backend. The backend holds
the upload only in temporary files while decoding/transcribing and removes
those files afterward. No account or database is used.

## Android APK

The Android app wraps the existing frontend with Capacitor. The model still runs
in the FastAPI backend; the APK is a microphone-enabled client and requires a
reachable backend URL.

1. Install Android Studio with Android SDK API 36 and a JDK 21+.
2. From `frontend`, install dependencies:

   ```powershell
   npm install
   ```

3. Copy `.env.android.example` to `.env.android`, then set `VITE_API_URL` to an
   HTTPS URL for the backend. Do not use `localhost` for a remote backend:
   on a phone, that refers to the phone itself. Plain HTTP backend URLs can be
   blocked as mixed content in the Android WebView.
   For a backend running on your computer, use a reachable HTTPS address (for
   example, through an HTTPS reverse proxy or tunnel); the packaged app does
   not enable insecure mixed-content requests.
4. Configure the backend's `CORS_ORIGINS` with `https://localhost` and any other
   frontend origins that need access.
5. Build the web assets and sync them into Android:

   ```powershell
   npm run android:sync
   ```

6. Open the Android project in Android Studio (`npm run android:open`) or build
   a debug APK from PowerShell:

   ```powershell
   Set-Location android
   .\gradlew.bat assembleDebug
   ```

   The debug APK is written under
   `android\app\build\outputs\apk\debug\app-debug.apk`. Install it on an Android
   device, allow microphone access, and test live transcription and finalization
   against the configured backend. Recording stops when the app is backgrounded.

For distribution, create a signed release APK with a user-managed signing key.
Do not commit the signing key or its passwords.

## Verification

Run the backend tests:

```powershell
.\.venv\Scripts\python.exe -m pytest backend\tests
```

Build the frontend:

```powershell
Set-Location frontend
npm run build
```

Provide a Carpathian Romani sample recording to verify real transcription
quality. This project does not train the model, translate text, or apply
post-transcription corrections.

## GPU validation

The local developer machine may not have enough memory to load MMS-1B-All.
Use [the Colab validation notebook](./notebooks/validate_mms_colab.ipynb) with
an available GPU runtime and a consented Romani audio sample before selecting
a production inference host. Free Colab GPU access is variable and is for
interactive notebook validation, not hosting the app.
