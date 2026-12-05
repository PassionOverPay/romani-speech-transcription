import asyncio
import json
import logging
import os
import shutil
import subprocess
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import (
    FastAPI,
    File,
    HTTPException,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware

from .asr import MmsTranscriber, Transcriber

SAMPLE_RATE = 16_000
STREAM_CHUNK_SECONDS = 4
STREAM_CONTEXT_SECONDS = 1
STREAM_MAX_PENDING_SECONDS = 12
STREAM_MAX_FRAME_SECONDS = 1
UPLOAD_SUFFIXES = {
    "audio/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/webm": ".webm",
}
logger = logging.getLogger(__name__)


def find_ffmpeg() -> str | None:
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg

    try:
        from imageio_ffmpeg import get_ffmpeg_exe
    except ImportError:
        return None
    try:
        return get_ffmpeg_exe()
    except RuntimeError:
        return None


def convert_and_transcribe(
    input_path: Path,
    output_path: Path,
    ffmpeg_path: str,
    transcriber: Transcriber,
) -> str:
    import soundfile

    try:
        subprocess.run(
            [
                ffmpeg_path,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(input_path),
                "-ac",
                "1",
                "-ar",
                str(SAMPLE_RATE),
                "-c:a",
                "pcm_s16le",
                str(output_path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=503,
            detail="FFmpeg nu este disponibil pe server.",
        ) from exc
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=422,
            detail="Fișierul audio încărcat nu a putut fi decodat. Încearcă o altă înregistrare.",
        ) from exc

    try:
        audio, sample_rate = soundfile.read(output_path, dtype="float32")
    except (RuntimeError, ValueError) as exc:
        raise HTTPException(
            status_code=422,
            detail="Fișierul audio încărcat nu a putut fi decodat. Încearcă o altă înregistrare.",
        ) from exc

    if audio.size == 0 or sample_rate != SAMPLE_RATE:
        raise HTTPException(
            status_code=422,
            detail="Fișierul audio este gol sau nu a putut fi convertit.",
        )

    return transcriber.transcribe(audio)


def append_streaming_transcript(
    committed: str,
    previous: str,
    current: str,
) -> tuple[str, str]:
    previous_words = previous.split()
    current_words = current.split()

    if not current_words:
        return committed, current

    if not previous_words:
        committed = " ".join(part for part in (committed, current) if part)
        return committed, current

    overlap = 0
    for candidate_size in range(min(len(previous_words), len(current_words)), 0, -1):
        previous_suffix = previous_words[-candidate_size:]
        current_prefix = current_words[:candidate_size]
        if all(
            old.casefold().strip(".,!?;:")
            == new.casefold().strip(".,!?;:")
            for old, new in zip(previous_suffix, current_prefix)
        ):
            overlap = candidate_size
            break

    new_words = current_words[overlap:] if overlap else current_words
    if new_words:
        committed = " ".join(part for part in (committed, " ".join(new_words)) if part)
    return committed, current


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.transcriber = MmsTranscriber()
    yield


app = FastAPI(title="Transcriere audio în romani", lifespan=lifespan)
allowed_origins = [
    origin.strip()
    for origin in os.getenv(
        "CORS_ORIGINS",
        "http://localhost:5173,https://localhost",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


@app.get("/health")
def health(request: Request) -> dict[str, bool]:
    return {
        "model_ready": getattr(request.app.state, "transcriber", None) is not None,
        "ffmpeg_available": find_ffmpeg() is not None,
    }


@app.post("/api/transcribe")
def transcribe(
    request: Request,
    file: Annotated[UploadFile, File()],
) -> dict[str, str]:
    transcriber = getattr(request.app.state, "transcriber", None)
    if transcriber is None:
        raise HTTPException(status_code=503, detail="Modelul de recunoaștere vocală nu este pregătit.")

    ffmpeg_path = find_ffmpeg()
    if ffmpeg_path is None:
        raise HTTPException(status_code=503, detail="FFmpeg nu este disponibil pe server.")

    content_type = (file.content_type or "").split(";", maxsplit=1)[0].lower()
    suffix = UPLOAD_SUFFIXES.get(content_type, ".audio")

    with tempfile.TemporaryDirectory(prefix="romani-asr-") as temp_dir:
        input_path = Path(temp_dir) / f"recording{suffix}"
        output_path = Path(temp_dir) / "converted.wav"
        file.file.seek(0)
        with input_path.open("wb") as audio_file:
            shutil.copyfileobj(file.file, audio_file)

        if input_path.stat().st_size == 0:
            raise HTTPException(status_code=422, detail="Fișierul audio încărcat este gol.")

        text = convert_and_transcribe(
            input_path,
            output_path,
            ffmpeg_path,
            transcriber,
        )
    return {"text": text}


@app.websocket("/api/transcribe/stream")
async def transcribe_stream(websocket: WebSocket) -> None:
    origin = websocket.headers.get("origin")
    if origin and origin not in allowed_origins:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    transcriber: Transcriber | None = getattr(websocket.app.state, "transcriber", None)
    if transcriber is None:
        await websocket.send_json(
            {"type": "error", "detail": "Modelul de recunoaștere vocală nu este pregătit."}
        )
        await websocket.close(code=1013)
        return

    try:
        start_message = await websocket.receive_json()
    except (ValueError, WebSocketDisconnect):
        await websocket.close(code=1003)
        return

    if (
        not isinstance(start_message, dict)
        or start_message.get("type") != "start"
        or start_message.get("sample_rate") != SAMPLE_RATE
    ):
        await websocket.send_json(
            {"type": "error", "detail": "Era așteptat un flux audio de 16 kHz."}
        )
        await websocket.close(code=1003)
        return

    await websocket.send_json({"type": "ready"})

    import numpy as np

    chunk_limit = STREAM_CHUNK_SECONDS * SAMPLE_RATE * 4
    context_limit = STREAM_CONTEXT_SECONDS * SAMPLE_RATE * 4
    pending_limit = STREAM_MAX_PENDING_SECONDS * SAMPLE_RATE * 4
    max_frame_bytes = STREAM_MAX_FRAME_SECONDS * SAMPLE_RATE * 4
    pending_audio = bytearray()
    context_audio = bytearray()
    committed = ""
    previous_hypothesis = ""
    decode_context = b""
    backlog_warning_sent = False
    decode_task: asyncio.Task[str] | None = None
    receive_task: asyncio.Task[dict[str, Any]] | None = asyncio.create_task(
        websocket.receive()
    )

    try:
        while receive_task is not None:
            wait_tasks: set[asyncio.Task[Any]] = {receive_task}
            if decode_task is not None:
                wait_tasks.add(decode_task)
            completed, _ = await asyncio.wait(
                wait_tasks,
                return_when=asyncio.FIRST_COMPLETED,
            )

            if decode_task is not None and decode_task in completed:
                try:
                    hypothesis = decode_task.result()
                except Exception:
                    logger.exception("Streaming transcription failed")
                    await websocket.send_json(
                        {"type": "error", "detail": "Transcrierea live a eșuat."}
                    )
                    await websocket.close(code=1011)
                    return

                committed, previous_hypothesis = append_streaming_transcript(
                    committed,
                    previous_hypothesis,
                    hypothesis,
                )
                context_audio = bytearray(decode_context)
                await websocket.send_json({"type": "partial", "text": committed})
                decode_task = None

            if receive_task in completed:
                message = receive_task.result()
                receive_task = None

                if message["type"] == "websocket.disconnect":
                    break

                if message.get("bytes") is not None:
                    frame = message["bytes"]
                    if (
                        len(frame) == 0
                        or len(frame) > max_frame_bytes
                        or len(frame) % 4
                    ):
                        await websocket.send_json(
                            {"type": "error", "detail": "Dimensiunea cadrului audio nu este validă."}
                        )
                        await websocket.close(code=1003)
                        return

                    frame_samples = np.frombuffer(frame, dtype="<f4")
                    if not np.isfinite(frame_samples).all():
                        await websocket.send_json(
                            {"type": "error", "detail": "Cadrul audio conține eșantioane nevalide."}
                        )
                        await websocket.close(code=1003)
                        return

                    pending_audio.extend(frame)
                    if len(pending_audio) > pending_limit:
                        del pending_audio[: len(pending_audio) - pending_limit]
                        context_audio.clear()
                        previous_hypothesis = ""
                        if not backlog_warning_sent:
                            await websocket.send_json(
                                {
                                    "type": "warning",
                                    "detail": (
                                        "Transcrierea live a rămas în urmă; transcrierea "
                                        "finală va folosi totuși înregistrarea completă."
                                    ),
                                }
                            )
                            backlog_warning_sent = True
                elif message.get("text") is not None:
                    try:
                        control_message = json.loads(message["text"])
                    except json.JSONDecodeError:
                        control_message = None
                    if (
                        isinstance(control_message, dict)
                        and control_message.get("type") == "stop"
                    ):
                        break

                receive_task = asyncio.create_task(websocket.receive())

            if (
                decode_task is None
                and len(pending_audio) >= chunk_limit
            ):
                fresh_audio = bytes(pending_audio[:chunk_limit])
                del pending_audio[:chunk_limit]
                audio_bytes = bytes(context_audio) + fresh_audio
                decode_context = audio_bytes[-context_limit:]
                audio = np.frombuffer(audio_bytes, dtype="<f4").copy()
                decode_task = asyncio.create_task(
                    asyncio.to_thread(transcriber.transcribe, audio)
                )
    except WebSocketDisconnect:
        pass
    finally:
        if receive_task is not None:
            receive_task.cancel()
        if decode_task is not None:
            decode_task.cancel()
