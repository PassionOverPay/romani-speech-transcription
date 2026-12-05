import threading
from typing import Any, Protocol


class Transcriber(Protocol):
    def transcribe(self, audio: Any) -> str: ...


class MmsTranscriber:
    def __init__(self) -> None:
        import torch
        from transformers import AutoProcessor, Wav2Vec2ForCTC

        model_id = "facebook/mms-1b-all"
        target_lang = "rmc-script_latin"
        self._torch = torch
        self._processor = AutoProcessor.from_pretrained(
            model_id,
            target_lang=target_lang,
        )
        self._model = Wav2Vec2ForCTC.from_pretrained(
            model_id,
            target_lang=target_lang,
            ignore_mismatched_sizes=True,
        )
        self._device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self._model.to(self._device)
        self._model.eval()
        self._inference_lock = threading.Lock()

    def transcribe(self, audio: Any) -> str:
        inputs = self._processor(audio, sampling_rate=16_000, return_tensors="pt")
        inputs = inputs.to(self._device)
        with self._inference_lock, self._torch.inference_mode():
            logits = self._model(**inputs).logits
            token_ids = self._torch.argmax(logits, dim=-1)
        return self._processor.batch_decode(token_ids)[0].strip()
