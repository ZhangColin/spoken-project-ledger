import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  clearVoiceSettings,
  isVoiceSettingsValid,
  readVoiceSettings,
  saveVoiceSettings,
  VOICE_SETTINGS_SESSION_KEY,
} from "../src/app/voice-key-storage.js";

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

const initialSettings = {
  baseUrl: "https://api.synthetic-provider.example",
  model: "custom-model-v1",
  transcriptionMode: "compatible",
  transcriptionBaseUrl: "",
  transcriptionModel: "custom-speech-model",
  separateTranscription: false,
  shareTranscriptionKey: true,
  apiKeyConfigured: true,
  transcriptionApiKeyConfigured: false,
};

test("session cache stores safe account metadata only and can be updated or cleared", () => {
  const sessionStorage = memoryStorage();
  const key = "synthetic-provider-key-that-must-not-be-cached";
  assert.equal(saveVoiceSettings(sessionStorage, { ...initialSettings, apiKey: key }), true);
  assert.equal(isVoiceSettingsValid(readVoiceSettings(sessionStorage)), true);
  assert.deepEqual([...sessionStorage.values.keys()], [VOICE_SETTINGS_SESSION_KEY]);
  assert.deepEqual(readVoiceSettings(sessionStorage), initialSettings);
  assert.equal(sessionStorage.getItem(VOICE_SETTINGS_SESSION_KEY).includes(key), false);
  assert.equal("apiKey" in JSON.parse(sessionStorage.getItem(VOICE_SETTINGS_SESSION_KEY)), false);

  assert.equal(saveVoiceSettings(sessionStorage, {
    ...initialSettings,
    model: "another-manual-model",
  }), true);
  assert.equal(readVoiceSettings(sessionStorage).model, "another-manual-model");

  clearVoiceSettings(sessionStorage);
  assert.equal(readVoiceSettings(sessionStorage), null);
  assert.equal(sessionStorage.values.size, 0);
});

test("DeepSeek preset mode can share the key and uses no OpenAI credential shape rule", () => {
  const sessionStorage = memoryStorage();
  assert.equal(saveVoiceSettings(sessionStorage, {
    ...initialSettings,
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    transcriptionMode: "deepseek-asr",
    separateTranscription: false,
    shareTranscriptionKey: true,
  }), true);
  assert.equal(readVoiceSettings(sessionStorage).transcriptionMode, "deepseek-asr");
});

test("invalid keys, insecure URLs, and missing model names fail closed without storage", () => {
  const sessionStorage = memoryStorage();
  for (const invalid of [
    { ...initialSettings, baseUrl: "http://api.synthetic-provider.example" },
    { ...initialSettings, baseUrl: "https://user:pass@api.synthetic-provider.example" },
    { ...initialSettings, model: " " },
  ]) {
    assert.equal(saveVoiceSettings(sessionStorage, invalid), false);
  }
  assert.equal(sessionStorage.values.size, 0);
});

test("separate compatible transcription config can use another endpoint and credential", () => {
  const sessionStorage = memoryStorage();
  assert.equal(saveVoiceSettings(sessionStorage, {
    ...initialSettings,
    separateTranscription: true,
    shareTranscriptionKey: false,
    transcriptionApiKeyConfigured: true,
    transcriptionBaseUrl: "https://speech.synthetic-provider.example/v1",
    transcriptionModel: "speech-model-custom",
  }), true);
  const saved = readVoiceSettings(sessionStorage);
  assert.equal(saved.transcriptionBaseUrl, "https://speech.synthetic-provider.example/v1");
  assert.equal(saved.transcriptionApiKeyConfigured, true);
});

test("settings UI masks credentials and logout clears all voice configuration", async () => {
  const ui = await readFile(new URL("../src/app/voice-provider-settings.tsx", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  const capture = await readFile(new URL("../src/app/voice-task-capture.tsx", import.meta.url), "utf8");
  const client = await readFile(new URL("../src/app/voice-settings-client.js", import.meta.url), "utf8");
  const storage = await readFile(new URL("../src/app/voice-key-storage.js", import.meta.url), "utf8");
  assert.match(ui, /type="password"/);
  assert.match(ui, /测试连通并获取模型/);
  assert.match(ui, /deepseek-flash/);
  assert.match(ui, /deepseek-v4-pro/);
  assert.match(ui, /留空则保留账号已保存的密钥/);
  assert.match(ui, /saveAccountVoiceSettings/);
  assert.match(ui, /X-Voice-API-Key/);
  assert.match(app, /clearVoiceSettings\(window\.sessionStorage\)/);
  assert.match(app, /clearVoiceKey\(\)/);
  assert.match(client, /\/api\/voice\/settings/);
  assert.match(capture, /loadAccountVoiceSettings/);
  assert.doesNotMatch(capture, /X-Voice-API-Key|X-Voice-Transcription-Key/);
  assert.match(capture, /transcriptionMode === "deepseek-asr"/);
  assert.doesNotMatch(`${ui}\n${capture}\n${storage}`, /console\.(log|info|warn|error)\s*\(/);
});
