import struct
import tempfile
import wave
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.app.main import (
    SAMPLE_RATE,
    app,
    append_streaming_transcript,
    convert_and_transcribe,
    find_ffmpeg,
)


def client_with_mock_model() -> TestClient:
    return TestClient(app)


def test_empty_upload_is_rejected():
    with patch("backend.app.main.MmsTranscriber", return_value=object()):
        with client_with_mock_model() as client:
            response = client.post(
                "/api/transcribe",
                files={"file": ("empty.webm", b"", "audio/webm")},
            )

    assert response.status_code == 422
    assert "gol" in response.json()["detail"].lower()


def test_native_capacitor_origin_is_allowed_by_default():
    with patch("backend.app.main.MmsTranscriber", return_value=object()):
        with client_with_mock_model() as client:
            response = client.get("/health", headers={"Origin": "https://localhost"})

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "https://localhost"


def test_undecodable_upload_is_rejected():
    with patch("backend.app.main.MmsTranscriber", return_value=object()):
        with client_with_mock_model() as client:
            response = client.post(
                "/api/transcribe",
                files={"file": ("invalid.webm", b"not audio", "audio/webm")},
            )

    assert response.status_code == 422
    assert "nu a putut fi decodat" in response.json()["detail"].lower()


def test_audio_is_converted_to_mono_16khz_before_inference():
    class FakeTranscriber:
        def transcribe(self, audio):
            assert audio.ndim == 1
            assert audio.size == 1_600
            return "test transcription"

    with tempfile.TemporaryDirectory() as temp_dir:
        input_path = Path(temp_dir) / "stereo.wav"
        output_path = Path(temp_dir) / "mono-16khz.wav"
        frames = struct.pack("<hh", 1000, -1000) * 4_800
        with wave.open(str(input_path), "wb") as audio_file:
            audio_file.setnchannels(2)
            audio_file.setsampwidth(2)
            audio_file.setframerate(48_000)
            audio_file.writeframes(frames)

        text = convert_and_transcribe(
            input_path,
            output_path,
            find_ffmpeg(),
            FakeTranscriber(),
        )

    assert text == "test transcription"


def test_streaming_transcripts_append_only_new_words_from_overlap():
    committed, previous = append_streaming_transcript(
        "",
        "",
        "One two three four five",
    )

    committed, previous = append_streaming_transcript(
        committed,
        previous,
        "three four five six seven",
    )

    assert committed == "One two three four five six seven"


def test_streaming_transcripts_append_when_asr_windows_have_no_textual_overlap():
    committed, previous = append_streaming_transcript("", "", "One two three")
    committed, _ = append_streaming_transcript(committed, previous, "Four five")

    assert committed == "One two three Four five"


def test_streaming_websocket_transcribes_audio_chunks_and_appends_text():
    class FakeTranscriber:
        def __init__(self):
            self.results = iter(
                [
                    "one two three four five",
                    "four five six seven",
                ]
            )
            self.audio_sizes = []

        def transcribe(self, audio):
            assert audio.ndim == 1
            assert audio.dtype.name == "float32"
            self.audio_sizes.append(audio.size)
            return next(self.results)

    with patch("backend.app.main.MmsTranscriber", return_value=FakeTranscriber()):
        with client_with_mock_model() as client:
            with client.websocket_connect("/api/transcribe/stream") as websocket:
                websocket.send_json({"type": "start", "sample_rate": SAMPLE_RATE})
                assert websocket.receive_json() == {"type": "ready"}

                frame = struct.pack("<f", 0.1) * 3_200
                for _ in range(20):
                    websocket.send_bytes(frame)
                assert websocket.receive_json() == {
                    "type": "partial",
                    "text": "one two three four five",
                }

                for _ in range(20):
                    websocket.send_bytes(frame)
                assert websocket.receive_json() == {
                    "type": "partial",
                    "text": "one two three four five six seven",
                }
                websocket.send_json({"type": "stop"})

            assert app.state.transcriber.audio_sizes == [
                4 * SAMPLE_RATE,
                5 * SAMPLE_RATE,
            ]
