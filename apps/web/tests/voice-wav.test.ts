import { describe, expect, it } from "bun:test";
import { PcmDownsampler, encodeWav } from "../src/voice-wav";

describe("PcmDownsampler", () => {
  it("averages 48 kHz capture into 16 kHz samples across chunks", () => {
    const downsampler = new PcmDownsampler(48_000);
    downsampler.push(new Float32Array([0.5, 0.5, 0.5, 1, 1]));
    downsampler.push(new Float32Array([1, -1, -1, -1]));
    expect(downsampler.rate).toBe(16_000);
    expect(downsampler.chunks.flatMap((chunk) => [...chunk])).toEqual([
      Math.trunc(0.5 * 0x7fff),
      0x7fff,
      -0x8000,
    ]);
    expect(downsampler.samples).toBe(3);
  });

  it("keeps capture rates at or below 16 kHz", () => {
    const downsampler = new PcmDownsampler(8_000);
    downsampler.push(new Float32Array([0, 0.25, -0.25]));
    expect(downsampler.rate).toBe(8_000);
    expect(downsampler.samples).toBe(3);
  });

  it("handles fractional ratios without drifting", () => {
    const downsampler = new PcmDownsampler(44_100);
    for (let chunk = 0; chunk < 100; chunk++) downsampler.push(new Float32Array(441));
    // Floating-point boundaries can move the last sample across the chunk edge.
    expect(Math.abs(downsampler.samples - 16_000)).toBeLessThanOrEqual(1);
  });

  it("reports the RMS level of each chunk", () => {
    const downsampler = new PcmDownsampler(16_000);
    expect(downsampler.push(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
  });
});

describe("encodeWav", () => {
  it("writes a 16-bit mono PCM header and little-endian samples", async () => {
    const wav = encodeWav([new Int16Array([1, -2]), new Int16Array([3])], 16_000);
    expect(wav.type).toBe("audio/wav");
    const view = new DataView(await wav.arrayBuffer());
    const ascii = (offset: number) =>
      String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
    expect(ascii(0)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + 6);
    expect(ascii(8)).toBe("WAVE");
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([
      1, -2, 3,
    ]);
  });
});
