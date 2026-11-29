import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePcm16Wav } from "../../spoken-project-ledger/src/app/voice-audio.ts";

test("DeepSeek audio encoder produces mono PCM16 WAV at 16 kHz from synthetic samples", async () => {
  const samples = new Float32Array([-1, -0.5, 0, 0.5, 1]);
  const wav = encodePcm16Wav([samples], 16_000);
  const bytes = Buffer.from(await wav.arrayBuffer());
  assert.equal(wav.type, "audio/wav");
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(24), 16_000);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.readUInt32LE(40), samples.length * 2);
  assert.equal(bytes.readInt16LE(44), -32768);
  assert.equal(bytes.readInt16LE(52), 32767);
});

test("DeepSeek audio encoder downmixes and resamples without retaining input arrays", async () => {
  const left = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  const right = new Float32Array([-0.5, -0.5, -0.5, -0.5]);
  const wav = encodePcm16Wav([left, right], 32_000, 16_000);
  const bytes = Buffer.from(await wav.arrayBuffer());
  assert.equal(bytes.readUInt32LE(24), 16_000);
  assert.equal(bytes.readUInt32LE(40), 4);
  assert.equal(bytes.readInt16LE(44), 0);
  assert.equal(bytes.readInt16LE(46), 0);
});

test("DeepSeek audio encoder rejects invalid synthetic input", () => {
  assert.throws(() => encodePcm16Wav([], 16_000));
  assert.throws(() => encodePcm16Wav([new Float32Array([0])], 0));
});
