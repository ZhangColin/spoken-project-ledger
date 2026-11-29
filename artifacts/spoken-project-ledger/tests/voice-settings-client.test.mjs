import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { clearVoiceSettings, readVoiceSettings, saveVoiceSettings } from "../src/app/voice-key-storage.js";
import {
  loadAccountVoiceSettings,
  saveAccountVoiceSettings,
} from "../src/app/voice-settings-client.js";

const settings = {
  baseUrl: "https://api.synthetic-provider.example",
  model: "synthetic-organize-model",
  transcriptionMode: "compatible",
  transcriptionBaseUrl: "https://speech.synthetic-provider.example",
  transcriptionModel: "synthetic-speech-model",
  separateTranscription: true,
  shareTranscriptionKey: true,
  apiKeyConfigured: true,
  transcriptionApiKeyConfigured: false,
};

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; },
  };
}

test("a refresh reloads account metadata from the server without returning a key", async () => {
  const storage = memoryStorage();
  const result = await loadAccountVoiceSettings(
    async (url, init) => {
      assert.equal(url, "/api/voice/settings");
      assert.equal(init.method, "GET");
      return response({ settings });
    },
    storage,
    "synthetic-owner",
  );
  assert.equal(result.error, null);
  assert.deepEqual(result.settings, settings);
  assert.equal(result.unauthorized, false);
  assert.equal("apiKey" in readVoiceSettings(storage), false);
});

test("a missing-table or read failure preserves safe cached state and clearly blocks use", async () => {
  const storage = memoryStorage();
  saveVoiceSettings(storage, settings);
  const result = await loadAccountVoiceSettings(
    async () => response({
      error: "VOICE_SETTINGS_STORAGE_NOT_READY",
      message: "账号配置存储尚未就绪；没有保存或返回密钥。",
    }, 503),
    storage,
    "synthetic-owner",
  );
  assert.deepEqual(result.settings, settings);
  assert.match(result.error, /存储尚未就绪/);
  assert.match(result.error, /录音和配置操作已禁用/);
  assert.equal(result.unauthorized, false);
  assert.equal(readVoiceSettings(storage).apiKeyConfigured, true);
});

test("confirmed unauthorized response clears cached metadata only after the server rejects the session", async () => {
  const storage = memoryStorage();
  saveVoiceSettings(storage, settings);
  const result = await loadAccountVoiceSettings(
    async () => response({ message: "请先登录。" }, 401),
    storage,
    "synthetic-owner",
  );
  assert.equal(result.settings, null);
  assert.equal(result.unauthorized, true);
  assert.equal(readVoiceSettings(storage), null);
});

test("failed save rejects without caching settings or returning a success state", async () => {
  const storage = memoryStorage();
  await assert.rejects(
    () => saveAccountVoiceSettings(
      async () => response({
        error: "VOICE_SETTINGS_STORAGE_NOT_READY",
        message: "账号配置存储尚未就绪；没有保存或返回密钥。",
      }, 503),
      storage,
      "synthetic-owner",
      {
        apiKey: "synthetic-api-key",
        settings: { base_url: settings.baseUrl, model: settings.model },
      },
    ),
    /存储尚未就绪/,
  );
  assert.equal(readVoiceSettings(storage), null);
});

test("successful save sends keys only in headers and caches metadata without key material", async () => {
  const storage = memoryStorage();
  const apiKey = "synthetic-api-key-never-persisted";
  let sent;
  const saved = await saveAccountVoiceSettings(
    async (_url, init) => {
      sent = init;
      return response({ settings });
    },
    storage,
    "synthetic-owner",
    {
      apiKey,
      transcriptionApiKey: "",
      settings: {
        base_url: settings.baseUrl,
        model: settings.model,
        transcription_mode: settings.transcriptionMode,
        transcription_base_url: settings.transcriptionBaseUrl,
        transcription_model: settings.transcriptionModel,
        separate_transcription: settings.separateTranscription,
        share_transcription_key: settings.shareTranscriptionKey,
      },
    },
  );
  assert.deepEqual(saved, settings);
  assert.equal(sent.headers["X-Voice-API-Key"], apiKey);
  assert.equal(sent.body.includes(apiKey), false);
  assert.equal(JSON.stringify(readVoiceSettings(storage)).includes(apiKey), false);
  assert.equal(clearVoiceSettings(storage), undefined);
});

test("the UI only shows save success after the server-confirmed save resolves", async () => {
  const ui = await readFile(new URL("../src/app/voice-provider-settings.tsx", import.meta.url), "utf8");
  const capture = await readFile(new URL("../src/app/voice-task-capture.tsx", import.meta.url), "utf8");
  const client = await readFile(new URL("../src/app/voice-settings-client.js", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(ui.indexOf("await saveAccountVoiceSettings") < ui.indexOf("配置已保存到当前登录账号"));
  assert.match(ui, /catch \(cause\)[\s\S]*setError/);
  assert.match(ui, /formDisabled = disabled \|\| loading/);
  assert.match(capture, /settingsLoadError/);
  assert.match(client, /录音和配置操作已禁用/);
  assert.match(app, /statusOf\(error\) === 401[\s\S]*clearVoiceKey\(\)/);
  const sessionCheck = app.slice(app.indexOf("function AuthenticatedApp"));
  assert.ok(sessionCheck.indexOf("getLedgerLoginSession()") < sessionCheck.indexOf("clearVoiceKey()"));
});
