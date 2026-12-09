/** Speech models are trained on 16 kHz audio, and 16-bit mono at that rate is 32 KB per second. */
export const VOICE_SAMPLE_RATE = 16_000;
/** Ten minutes of 16 kHz WAV is 19.2 MB, under both the 25 MB upload and 20 MB inline-media limits. */
export const VOICE_MAX_SECONDS = 600;

/**
 * Averages each window of capture samples into one 16 kHz sample. The box filter removes most
 * energy above 8 kHz, which is enough for speech recognition. Capture below 16 kHz keeps its rate.
 */
export class PcmDownsampler {
  readonly rate: number;
  readonly chunks: Int16Array[] = [];
  samples = 0;
  private readonly ratio: number;
  private sum = 0;
  private count = 0;
  private position = 0;

  constructor(inputRate: number) {
    this.rate = Math.min(inputRate, VOICE_SAMPLE_RATE);
    this.ratio = inputRate / this.rate;
  }

  /** Adds capture samples and returns their RMS level from 0 to 1. */
  push(input: Float32Array): number {
    const output = new Int16Array(Math.ceil((input.length + this.count) / this.ratio) + 1);
    let written = 0;
    let energy = 0;
    for (const sample of input) {
      energy += sample * sample;
      this.sum += sample;
      this.count++;
      this.position++;
      if (this.position < this.ratio) continue;
      this.position -= this.ratio;
      const value = Math.max(-1, Math.min(1, this.sum / this.count));
      output[written++] = value < 0 ? value * 0x8000 : value * 0x7fff;
      this.sum = 0;
      this.count = 0;
    }
    this.chunks.push(output.subarray(0, written));
    this.samples += written;
    return input.length ? Math.sqrt(energy / input.length) : 0;
  }
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let index = 0; index < text.length; index++)
    view.setUint8(offset + index, text.charCodeAt(index));
}

/** Encodes 16-bit little-endian mono PCM as a WAV file. */
export function encodeWav(chunks: readonly Int16Array[], rate: number): Blob {
  const samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = new DataView(new ArrayBuffer(44));
  writeAscii(header, 0, "RIFF");
  header.setUint32(4, 36 + samples * 2, true);
  writeAscii(header, 8, "WAVE");
  writeAscii(header, 12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  writeAscii(header, 36, "data");
  header.setUint32(40, samples * 2, true);
  const body = new DataView(new ArrayBuffer(samples * 2));
  let offset = 0;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      body.setInt16(offset, sample, true);
      offset += 2;
    }
  }
  return new Blob([header.buffer, body.buffer], { type: "audio/wav" });
}
