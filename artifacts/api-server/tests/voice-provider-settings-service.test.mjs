import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/lib/ledger-domain/model.ts";
import { createVoiceProviderSettingsService } from "../src/lib/voice-provider-settings-service.ts";

const validInput = {
  apiKey: "synthetic-organize-key-never-persisted-in-plaintext",
  baseUrl: "https://api.synthetic-provider.example",
  model: "synthetic-organize-model",
  transcriptionMode: "compatible",
  transcriptionApiKey: "synthetic-transcription-key-never-persisted-in-plaintext",
  transcriptionBaseUrl: "https://speech.synthetic-provider.example",
  transcriptionModel: "synthetic-speech-model",
  separateTranscription: true,
  shareTranscriptionKey: false,
};

function memoryRepository() {
  const rows = new Map();
  return {
    rows,
    async get(ownerId) {
      return rows.get(ownerId) ? structuredClone(rows.get(ownerId)) : null;
    },
    async put(row) {
      rows.set(row.ownerId, structuredClone(row));
    },
    async delete(ownerId) {
      rows.delete(ownerId);
    },
  };
}

test("provider keys save as owner-scoped values without an encryption secret and never return to metadata", async () => {
  const repository = memoryRepository();
  const service = createVoiceProviderSettingsService({ repository });
  const metadata = await service.save("synthetic-owner-a", validInput);
  const row = repository.rows.get("synthetic-owner-a");
  const serializedRow = JSON.stringify(row);
  assert.equal(serializedRow.includes(validInput.apiKey), true);
  assert.equal(serializedRow.includes(validInput.transcriptionApiKey), true);
  assert.equal(row.encryptedApiKey, validInput.apiKey);
  assert.equal(row.apiKeyNonce, "");
  assert.equal(row.apiKeyAuthTag, "");
  assert.equal(row.encryptedTranscriptionKey, validInput.transcriptionApiKey);
  assert.equal(row.transcriptionKeyNonce, "");
  assert.equal(row.transcriptionKeyAuthTag, "");
  assert.equal(metadata.apiKeyConfigured, true);
  assert.equal(metadata.transcriptionApiKeyConfigured, true);
  assert.equal("apiKey" in metadata, false);
  assert.equal("transcriptionApiKey" in metadata, false);

  const nextLogin = createVoiceProviderSettingsService({ repository });
  assert.deepEqual(await nextLogin.load("synthetic-owner-a"), {
    apiKey: validInput.apiKey,
    baseUrl: "https://api.synthetic-provider.example/v1",
    model: validInput.model,
    transcriptionMode: "compatible",
    transcriptionApiKey: validInput.transcriptionApiKey,
    transcriptionBaseUrl: "https://speech.synthetic-provider.example/v1",
    transcriptionModel: validInput.transcriptionModel,
    separateTranscription: true,
    shareTranscriptionKey: false,
  });
  const loadedMetadata = await nextLogin.getMetadata("synthetic-owner-a");
  assert.equal(JSON.stringify(loadedMetadata).includes(validInput.apiKey), false);
});

test("blank update keys preserve saved account keys and different owners remain isolated", async () => {
  const repository = memoryRepository();
  const service = createVoiceProviderSettingsService({ repository });
  await service.save("synthetic-owner-a", validInput);
  await service.save("synthetic-owner-a", {
    ...validInput,
    apiKey: "",
    transcriptionApiKey: "",
    model: "updated-organize-model",
  });
  const updated = await service.load("synthetic-owner-a");
  assert.equal(updated.apiKey, validInput.apiKey);
  assert.equal(updated.transcriptionApiKey, validInput.transcriptionApiKey);
  assert.equal(updated.shareTranscriptionKey, false);
  assert.equal(updated.model, "updated-organize-model");
  assert.equal(repository.rows.get("synthetic-owner-a").apiKeyNonce, "");

  await service.save("synthetic-owner-b", {
    ...validInput,
    apiKey: "synthetic-owner-b-key",
    transcriptionApiKey: "",
    separateTranscription: false,
    shareTranscriptionKey: true,
  });
  assert.equal((await service.load("synthetic-owner-b")).apiKey, "synthetic-owner-b-key");
  assert.equal((await service.load("synthetic-owner-a")).apiKey, validInput.apiKey);
});

test("shared transcription key is explicit and a separate key is required when sharing is disabled", async () => {
  const repository = memoryRepository();
  const service = createVoiceProviderSettingsService({ repository });
  const sharedInput = {
    ...validInput,
    apiKey: "synthetic-shared-key",
    transcriptionApiKey: "",
    separateTranscription: true,
    shareTranscriptionKey: true,
  };
  const metadata = await service.save("synthetic-shared-owner", sharedInput);
  assert.equal(metadata.shareTranscriptionKey, true);
  assert.equal(metadata.transcriptionApiKeyConfigured, false);
  assert.equal((await service.load("synthetic-shared-owner")).transcriptionApiKey, "");

  const noSeparateKey = {
    ...sharedInput,
    shareTranscriptionKey: false,
  };
  await assert.rejects(
    () => service.save("synthetic-missing-transcription-key-owner", noSeparateKey),
    (error) => error instanceof AppError && error.code === "VOICE_CONFIG_REQUIRED",
  );
  assert.equal(repository.rows.has("synthetic-missing-transcription-key-owner"), false);
});

test("saving and loading do not require an encryption environment variable", async () => {
  const repository = memoryRepository();
  const service = createVoiceProviderSettingsService({ repository });
  const metadata = await service.save("synthetic-owner", validInput);
  assert.equal(metadata.apiKeyConfigured, true);
  assert.equal((await createVoiceProviderSettingsService({ repository }).load("synthetic-owner")).apiKey, validInput.apiKey);
});

test("a missing settings table maps to a fixed storage-not-ready error for read and save", async () => {
  const repository = {
    async get() {
      throw Object.assign(new Error("synthetic raw database detail"), {
        code: "42P01",
        detail: "synthetic table name",
      });
    },
    async put() {
      throw new Error("unexpected insert");
    },
    async delete() {},
  };
  const service = createVoiceProviderSettingsService({ repository });
  for (const operation of [
    () => service.getMetadata("synthetic-owner"),
    () => service.save("synthetic-owner", validInput),
  ]) {
    await assert.rejects(operation, (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "VOICE_SETTINGS_STORAGE_NOT_READY");
      assert.equal(error.status, 503);
      assert.equal(error.message.includes("synthetic raw database detail"), false);
      assert.equal(error.message.includes("synthetic table name"), false);
      return true;
    });
  }
});

test("legacy encrypted rows are not treated as keys and can be replaced without a schema change", async () => {
  const repository = memoryRepository();
  const writer = createVoiceProviderSettingsService({ repository });
  await writer.save("synthetic-owner", validInput);
  const legacy = repository.rows.get("synthetic-owner");
  legacy.apiKeyNonce = "legacy-nonce";
  legacy.apiKeyAuthTag = "legacy-tag";
  legacy.transcriptionKeyNonce = "legacy-transcription-nonce";
  legacy.transcriptionKeyAuthTag = "legacy-transcription-tag";
  repository.rows.set("synthetic-owner", legacy);
  const reader = createVoiceProviderSettingsService({ repository });
  const metadata = await reader.getMetadata("synthetic-owner");
  assert.equal(metadata.apiKeyConfigured, false);
  assert.equal(metadata.transcriptionApiKeyConfigured, false);
  await assert.rejects(
    () => reader.load("synthetic-owner"),
    (error) => error instanceof AppError &&
      error.code === "VOICE_SETTINGS_UNAVAILABLE" &&
      !error.message.includes(validInput.apiKey),
  );
  await reader.save("synthetic-owner", {
    ...validInput,
    apiKey: "synthetic-replacement-key",
    transcriptionApiKey: "synthetic-replacement-transcription-key",
  });
  assert.equal((await reader.load("synthetic-owner")).apiKey, "synthetic-replacement-key");
  assert.equal(repository.rows.get("synthetic-owner").apiKeyNonce, "");
});

test("account metadata contains no key material and deletion remains available", async () => {
  const repository = memoryRepository();
  const ready = createVoiceProviderSettingsService({ repository });
  await ready.save("synthetic-owner", validInput);

  const metadata = await ready.getMetadata("synthetic-owner");
  assert.equal(JSON.stringify(metadata).includes(validInput.apiKey), false);
  assert.equal(JSON.stringify(metadata).includes(validInput.transcriptionApiKey), false);
  await ready.delete("synthetic-owner");
  assert.equal(repository.rows.has("synthetic-owner"), false);
});
