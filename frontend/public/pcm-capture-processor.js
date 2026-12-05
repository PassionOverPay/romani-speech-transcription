class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    this.inputSampleCount = 0;
    this.nextOutputPosition = 0;
    this.previousInputSample = 0;
    this.outputSamples = [];
    this.outputFrameSize = 3200;
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    output?.fill(0);

    if (!input || input.length === 0) {
      return true;
    }

    const inputStart = this.inputSampleCount;
    const inputEnd = inputStart + input.length;
    const sourceStep = sampleRate / this.targetSampleRate;

    while (this.nextOutputPosition < inputEnd - 1) {
      const leftIndex = Math.floor(this.nextOutputPosition);
      const rightIndex = leftIndex + 1;
      const leftSample =
        leftIndex < inputStart
          ? this.previousInputSample
          : input[leftIndex - inputStart];
      const rightSample =
        rightIndex < inputStart
          ? this.previousInputSample
          : input[rightIndex - inputStart];
      const fraction = this.nextOutputPosition - leftIndex;
      this.outputSamples.push(leftSample + (rightSample - leftSample) * fraction);
      this.nextOutputPosition += sourceStep;

      if (this.outputSamples.length === this.outputFrameSize) {
        const frame = new Float32Array(this.outputSamples);
        this.port.postMessage(frame.buffer, [frame.buffer]);
        this.outputSamples = [];
      }
    }

    this.inputSampleCount = inputEnd;
    this.previousInputSample = input[input.length - 1];
    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
