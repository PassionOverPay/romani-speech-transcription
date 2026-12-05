import { useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";

type Phase = "idle" | "requesting" | "recording" | "transcribing";

type StreamMessage = {
  type: string;
  text?: string;
  detail?: string;
};

const configuredApiUrl =
  import.meta.env.VITE_API_URL ??
  (Capacitor.isNativePlatform() ? "" : "http://localhost:8000");
const API_URL = configuredApiUrl.replace(/\/$/, "");
const WEBSOCKET_URL = API_URL.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
const configuredTimeout = Number(import.meta.env.VITE_API_TIMEOUT_MS ?? "300000");
const API_TIMEOUT_MS =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : 300000;
const MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

function getErrorMessage(error: unknown): string {
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return "Serviciul de transcriere a depășit timpul de așteptare. Încearcă din nou sau folosește o înregistrare mai scurtă.";
  }
  if (error instanceof TypeError) {
    return "Serviciul de transcriere nu este disponibil. Verifică conexiunea și încearcă din nou.";
  }
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "Accesul la microfon a fost refuzat. Permite accesul la microfon în browser și încearcă din nou.";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "Nu a fost găsit niciun microfon. Conectează un microfon și încearcă din nou.";
  }
  return error instanceof Error ? error.message : "A apărut o eroare. Încearcă din nou.";
}

function getResponseError(body: unknown, status: number): string {
  if (
    typeof body === "object" &&
    body !== null &&
    "detail" in body &&
    typeof body.detail === "string"
  ) {
    return body.detail;
  }
  if (status === 502 || status === 503 || status === 504) {
    return "Serviciul de transcriere este temporar indisponibil. Încearcă din nou.";
  }
  return `Transcrierea a eșuat (HTTP ${status}). Încearcă din nou.`;
}

function parseStreamMessage(data: unknown): StreamMessage | null {
  try {
    const message: unknown = JSON.parse(String(data));
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      typeof message.type === "string"
    ) {
      return {
        type: message.type,
        text:
          "text" in message && typeof message.text === "string"
            ? message.text
            : undefined,
        detail:
          "detail" in message && typeof message.detail === "string"
            ? message.detail
            : undefined,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("Conectarea la serviciul de transcriere live a eșuat."));
    }, 15000);

    const cleanup = () => {
      window.clearTimeout(timeout);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Conectarea la serviciul de transcriere live a eșuat."));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Serviciul de transcriere live a închis conexiunea."));
    };

    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
    socket.addEventListener("close", onClose, { once: true });
  });
}

function waitForStreamReady(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("Serviciul de transcriere live nu a devenit disponibil."));
    }, 15000);

    const cleanup = () => {
      window.clearTimeout(timeout);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
    };
    const onMessage = (event: MessageEvent) => {
      const message = parseStreamMessage(event.data);
      if (message?.type === "ready") {
        cleanup();
        resolve();
      } else if (message?.type === "error") {
        cleanup();
        reject(new Error(message.detail ?? "Transcrierea live nu a putut porni."));
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Serviciul de transcriere live a închis conexiunea."));
    };

    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose, { once: true });
  });
}

export default function App() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [transcription, setTranscription] = useState("");
  const [error, setError] = useState("");
  const [copyLabel, setCopyLabel] = useState("Copiază textul");
  const phaseRef = useRef<Phase>("idle");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const filterNodeRef = useRef<BiquadFilterNode | null>(null);
  const captureNodeRef = useRef<AudioWorkletNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recorderFailedRef = useRef(false);
  const intentionalStopRef = useRef(false);

  const updatePhase = (nextPhase: Phase) => {
    phaseRef.current = nextPhase;
    setPhase(nextPhase);
  };

  const stopAudioGraph = () => {
    if (captureNodeRef.current) {
      captureNodeRef.current.port.onmessage = null;
      captureNodeRef.current.disconnect();
      captureNodeRef.current.port.close();
      captureNodeRef.current = null;
    }
    sourceNodeRef.current?.disconnect();
    sourceNodeRef.current = null;
    filterNodeRef.current?.disconnect();
    filterNodeRef.current = null;
    silentGainRef.current?.disconnect();
    silentGainRef.current = null;

    const audioContext = audioContextRef.current;
    audioContextRef.current = null;
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
  };

  const closeStreamingSocket = () => {
    const socket = socketRef.current;
    socketRef.current = null;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "stop" }));
    }
    if (socket && socket.readyState < WebSocket.CLOSING) {
      socket.close();
    }
  };

  const releaseMicrophone = () => {
    stopAudioGraph();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    recorderRef.current = null;
  };

  const submitRecording = async (audio: Blob) => {
    updatePhase("transcribing");
    setError("");

    const formData = new FormData();
    formData.append("file", audio, "recording");

    try {
      const response = await fetch(`${API_URL}/api/transcribe`, {
        method: "POST",
        body: formData,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const responseText = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(responseText);
      } catch {
        if (!response.ok) {
          throw new Error(getResponseError(null, response.status));
        }
        throw new Error("Serverul a returnat un răspuns de transcriere nevalid.");
      }
      if (!response.ok) {
        throw new Error(getResponseError(body, response.status));
      }
      if (
        typeof body !== "object" ||
        body === null ||
        !("text" in body) ||
        typeof body.text !== "string"
      ) {
        throw new Error("Serverul a returnat un răspuns de transcriere nevalid.");
      }
      setTranscription(body.text);
    } catch (requestError) {
      setError(getErrorMessage(requestError));
    } finally {
      updatePhase("idle");
    }
  };

  const startRecording = async () => {
    updatePhase("requesting");
    setError("");
    setTranscription("");
    intentionalStopRef.current = false;

    try {
      if (!API_URL) {
        throw new Error(
          "Aplicația mobilă nu are configurată adresa serverului. Setează VITE_API_URL și reconstruiește APK-ul.",
        );
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Accesul la microfon necesită HTTPS sau localhost în acest browser.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const socket = new WebSocket(`${WEBSOCKET_URL}/api/transcribe/stream`);
      socket.binaryType = "arraybuffer";
      socket.onmessage = (event) => {
        const message = parseStreamMessage(event.data);
        if (message?.type === "partial" && typeof message.text === "string") {
          setTranscription(message.text);
        } else if (message?.type === "error") {
          setError(message.detail ?? "Transcrierea live a eșuat.");
        } else if (message?.type === "warning") {
          setError(message.detail ?? "Transcrierea live a rămas în urmă.");
        }
      };
      socket.onclose = () => {
        if (phaseRef.current === "recording" && !intentionalStopRef.current) {
          setError("Conexiunea pentru transcrierea live s-a întrerupt. Oprește înregistrarea pentru a finaliza transcrierea.");
        }
      };
      socketRef.current = socket;
      await waitForSocketOpen(socket);
      socket.send(JSON.stringify({ type: "start", sample_rate: 16000 }));
      await waitForStreamReady(socket);

      const audioContext = new AudioContext();
      audioContextRef.current = audioContext;
      await audioContext.audioWorklet.addModule("/pcm-capture-processor.js");
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }

      const sourceNode = audioContext.createMediaStreamSource(stream);
      const filterNode = audioContext.createBiquadFilter();
      filterNode.type = "lowpass";
      filterNode.frequency.value = 7500;
      const captureNode = new AudioWorkletNode(audioContext, "pcm-capture-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      captureNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(event.data);
        }
      };
      sourceNode.connect(filterNode);
      filterNode.connect(captureNode);
      captureNode.connect(silentGain);
      silentGain.connect(audioContext.destination);
      sourceNodeRef.current = sourceNode;
      filterNodeRef.current = filterNode;
      captureNodeRef.current = captureNode;
      silentGainRef.current = silentGain;

      const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(
        stream,
        mimeType ? { mimeType } : undefined,
      );
      chunksRef.current = [];
      recorderFailedRef.current = false;
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };
      recorder.onerror = () => {
        recorderFailedRef.current = true;
      };
      recorder.onstop = () => {
        releaseMicrophone();
        closeStreamingSocket();

        if (recorderFailedRef.current) {
          setError("Înregistrarea nu a putut fi finalizată. Încearcă din nou.");
          updatePhase("idle");
          return;
        }

        const recording = new Blob(chunksRef.current, {
          type: recorder.mimeType || "application/octet-stream",
        });
        chunksRef.current = [];
        if (recording.size === 0) {
          setError("Nu s-a înregistrat niciun sunet. Încearcă din nou.");
          updatePhase("idle");
          return;
        }
        void submitRecording(recording);
      };

      recorder.start();
      updatePhase("recording");
    } catch (startError) {
      intentionalStopRef.current = true;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
      releaseMicrophone();
      closeStreamingSocket();
      setError(getErrorMessage(startError));
      updatePhase("idle");
    }
  };

  const stopRecording = () => {
    intentionalStopRef.current = true;
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") {
      updatePhase("transcribing");
      stopAudioGraph();
      recorder.stop();
    }
  };

  const handleRecordButton = () => {
    if (phaseRef.current === "recording") {
      stopRecording();
    } else if (phaseRef.current === "idle") {
      void startRecording();
    }
  };

  const copyTranscription = async () => {
    try {
      await navigator.clipboard.writeText(transcription);
      setCopyLabel("Copiat");
      window.setTimeout(() => setCopyLabel("Copiază textul"), 1500);
    } catch {
      setError("Textul nu a putut fi copiat. Verifică permisiunile clipboardului din browser.");
    }
  };

  useEffect(
    () => () => {
      intentionalStopRef.current = true;
      const recorder = recorderRef.current;
      if (recorder?.state === "recording") {
        recorder.onstop = null;
        recorder.stop();
      }
      releaseMicrophone();
      closeStreamingSocket();
    },
    [],
  );

  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.visibilityState === "hidden" && phaseRef.current === "recording") {
        stopRecording();
      }
    };

    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => document.removeEventListener("visibilitychange", stopWhenHidden);
  }, []);

  const isBusy = phase === "requesting" || phase === "transcribing";
  const buttonLabel =
    phase === "requesting"
      ? "Se conectează la microfon…"
      : phase === "recording"
        ? "Oprește înregistrarea"
        : phase === "transcribing"
          ? "Se finalizează transcrierea…"
          : "Începe înregistrarea";

  return (
    <main className="page-shell">
      <section className="transcriber-card" aria-labelledby="page-title">
        <p className="eyebrow">Recunoaștere vocală în scop educațional</p>
        <h1 id="page-title">Transcriere audio în romani</h1>
        <p className="intro">
          Înregistrează vorbire în romani carpatin și obține transcrierea.
        </p>

        <div className="privacy-note">
          <strong>Confidențialitate:</strong> În timpul înregistrării, sunetul
          microfonului este transmis serverului configurat. Când oprești, înregistrarea
          este trimisă din nou pentru transcrierea finală. Fișierele audio nu sunt
          păstrate după procesare.
        </div>

        <button
          className={`record-button${phase === "recording" ? " is-recording" : ""}`}
          type="button"
          onClick={handleRecordButton}
          disabled={isBusy}
          aria-pressed={phase === "recording"}
        >
          {phase === "recording" && <span className="recording-dot" aria-hidden="true" />}
          {buttonLabel}
        </button>

        {phase === "recording" && (
          <p className="recording-status" role="status">
            Microfonul este activ. Textul live apare pe fragmente și este provizoriu;
            apasă „Oprește înregistrarea” pentru a obține transcrierea finală.
          </p>
        )}
        {phase === "transcribing" && (
          <p className="loading-status" role="status">
            <span className="spinner" aria-hidden="true" />
            Se finalizează înregistrarea…
          </p>
        )}
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}

        {transcription && (
          <section className="result" aria-labelledby="result-title">
            <div className="result-heading">
              <h2 id="result-title">
                {phase === "recording" ? "Transcriere live" : "Text recunoscut"}
              </h2>
              <button
                className="copy-button"
                type="button"
                onClick={() => void copyTranscription()}
              >
                {copyLabel}
              </button>
            </div>
            <p className="transcription-text">{transcription}</p>
          </section>
        )}
      </section>
      <footer>Folosește recunoașterea vocală Meta MMS. Nu este necesar un cont.</footer>
    </main>
  );
}
