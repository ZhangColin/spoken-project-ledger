export const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024;
export const DEEPSEEK_ASR_MAX_SECONDS = 120;
export const DEEPSEEK_ASR_SAMPLE_RATE = 16_000;

export function encodePcm16Wav(
  channels: readonly Float32Array[],
  inputSampleRate: number,
  outputSampleRate = DEEPSEEK_ASR_SAMPLE_RATE,
): Blob {
  if (
    !channels.length ||
    channels.some((channel) => channel.length !== channels[0]?.length) ||
    !channels[0]?.length ||
    !Number.isFinite(inputSampleRate) ||
    inputSampleRate < 1 ||
    !Number.isFinite(outputSampleRate) ||
    outputSampleRate < 1
  ) {
    throw new Error("无法把录音转换为 DeepSeek 所需的 WAV 音频。");
  }

  const inputFrames = channels[0].length;
  const outputFrames = Math.ceil(inputFrames * outputSampleRate / inputSampleRate);
  const dataBytes = outputFrames * 2;
  const bytes = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(bytes);
  const writeText = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, outputSampleRate, true);
  view.setUint32(28, outputSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);

  for (let outputIndex = 0; outputIndex < outputFrames; outputIndex += 1) {
    const inputPosition = outputIndex * inputSampleRate / outputSampleRate;
    const leftIndex = Math.min(Math.floor(inputPosition), inputFrames - 1);
    const rightIndex = Math.min(leftIndex + 1, inputFrames - 1);
    const mix = inputPosition - leftIndex;
    let sample = 0;
    for (const channel of channels) {
      sample += channel[leftIndex]! * (1 - mix) + channel[rightIndex]! * mix;
    }
    sample /= channels.length;
    const clipped = Math.max(-1, Math.min(1, sample));
    const pcm = clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff;
    view.setInt16(44 + outputIndex * 2, Math.round(pcm), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export async function convertRecordingToDeepSeekWav(blob: Blob): Promise<Blob> {
  const Context = window.AudioContext;
  if (!Context) throw new Error("此浏览器不支持音频转换，不能使用 DeepSeek 转写；没有切换到其他服务。");
  let context: AudioContext;
  try {
    context = new Context();
  } catch {
    throw new Error("此浏览器无法初始化音频转换，不能使用 DeepSeek 转写；没有切换到其他服务。");
  }
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    if (decoded.duration > DEEPSEEK_ASR_MAX_SECONDS) {
      throw new Error("DeepSeek 转写最多支持 120 秒录音；本次录音没有发送。");
    }
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index));
    const converted = encodePcm16Wav(channels, decoded.sampleRate);
    if (converted.size > DEEPSEEK_ASR_MAX_BYTES) {
      throw new Error("转换后的录音超过 DeepSeek 转写的 8 MiB 限制；没有发送。");
    }
    return converted;
  } catch (error) {
    if (error instanceof Error && error.message.includes("DeepSeek")) throw error;
    throw new Error("此浏览器无法解码当前录音格式供 DeepSeek 转写；没有改用其他服务。");
  } finally {
    await context.close().catch(() => undefined);
  }
}
