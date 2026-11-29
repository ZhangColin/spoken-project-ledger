import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAuthService } from "./app-auth-test-support.mjs";

process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL ||= "postgresql://synthetic:synthetic@127.0.0.1:1/synthetic_test";

const expressModule = await import("express");
const express = expressModule.default;
const [{ createApp }, { createVoiceRouter }, { getAccountScope }] = await Promise.all([
  import("../src/app.ts"),
  import("../src/routes/voice.ts"),
  import("../src/lib/auth.ts"),
]);

async function startVoiceServer(overrides = {}) {
  const auth = createMemoryAuthService();
  const ownerId = auth.ownerId;
  const router = createVoiceRouter({
    ensureAccount: async () => {},
    readLedger: async () => ({
      owner_id: ownerId,
      revision: 7,
      last_operation: "",
      data: {
        projects: [{ id: "synthetic-project", status: "active" }],
        tasks: [],
        documents: [],
        pending: [],
        settings: {},
        reminderLog: [],
      },
    }),
    isSafeProviderBaseUrl: async () => true,
    ...overrides,
  });
  const app = createApp({ authService: auth.service, apiRouter: router });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ username: auth.username, password: auth.password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  return {
    base,
    cookie,
    ownerId,
    scope: getAccountScope(ownerId),
    close: () => new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())),
  };
}

function voiceForm() {
  const body = new FormData();
  body.append("audio", new Blob(["synthetic audio"], { type: "audio/webm" }), "voice.webm");
  body.append("project_id", "synthetic-project");
  body.append("base_url", "https://api.synthetic-provider.example");
  body.append("model", "synthetic-model");
  body.append("transcription_mode", "compatible");
  body.append("transcription_model", "synthetic-speech-model");
  return body;
}

function scopedHeaders(running, extra = {}) {
  return {
    Cookie: running.cookie,
    Origin: running.base,
    "X-Ledger-Account-Scope": running.scope,
    ...extra,
  };
}

test("voice route fails closed without the user's request key and never uses a server fallback", async () => {
  let providerCalls = 0;
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async () => null,
    },
    organizeVoiceAudio: async () => {
      providerCalls += 1;
      return { transcript: "synthetic", tasks: [], questions: [] };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize`, {
      method: "POST",
      headers: scopedHeaders(running),
      body: voiceForm(),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, "VOICE_CONFIG_REQUIRED");
    assert.equal(providerCalls, 0);
  } finally {
    await running.close();
  }
});

test("transcribe-only route uses the authenticated account's saved key and returns no key or task drafts", async () => {
  const calls = [];
  const apiKey = "synthetic-account-transcription-key";
  let organizeCalls = 0;
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async (ownerId) => {
        assert.equal(ownerId, running.ownerId);
        return {
          apiKey,
          baseUrl: "https://organize.synthetic-provider.example/v1",
          model: "synthetic-organize-model",
          transcriptionMode: "compatible",
          transcriptionApiKey: "synthetic-separate-speech-key",
          transcriptionBaseUrl: "https://speech.synthetic-provider.example/v1",
          transcriptionModel: "synthetic-speech-model",
          separateTranscription: true,
          shareTranscriptionKey: false,
        };
      },
    },
    transcribeVoiceAudio: async (input) => {
      calls.push(input);
      return "synthetic transcript for a note";
    },
    organizeVoiceAudio: async () => {
      organizeCalls += 1;
      throw new Error("must not organize");
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/transcribe`, {
      method: "POST",
      headers: scopedHeaders(running),
      body: voiceForm(),
    });
    assert.equal(response.status, 200);
    const responseBody = await response.json();
    assert.deepEqual(responseBody, {
      transcript: "synthetic transcript for a note",
      base_version: 7,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].apiKey, apiKey);
    assert.equal(calls[0].transcriptionApiKey, "synthetic-separate-speech-key");
    assert.equal(calls[0].transcriptionBaseUrl, "https://speech.synthetic-provider.example/v1");
    assert.equal(organizeCalls, 0);
    assert.equal(JSON.stringify(responseBody).includes(apiKey), false);
  } finally {
    await running.close();
  }
});

test("transcription route rejects unauthenticated callers before reading audio", async () => {
  const running = await startVoiceServer();
  try {
    const response = await fetch(`${running.base}/api/voice/transcribe`, {
      method: "POST",
      body: voiceForm(),
    });
    assert.equal(response.status, 401);
  } finally {
    await running.close();
  }
});

test("optional transcript organization uses saved account configuration and makes no ledger write", async () => {
  let received;
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async () => ({
        apiKey: "synthetic-saved-organize-key",
        baseUrl: "https://saved.synthetic-provider.example/v1",
        model: "synthetic-organize-model",
        transcriptionMode: "deepseek-asr",
        transcriptionApiKey: "",
        transcriptionBaseUrl: "",
        transcriptionModel: "",
        separateTranscription: false,
        shareTranscriptionKey: true,
      }),
    },
    organizeVoiceTranscript: async (input) => {
      received = input;
      return {
        tasks: [{ title: "Synthetic task", next_action: "Review it", planned_date: null, project_id: "synthetic-project", possible_duplicates: [] }],
        questions: [],
      };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize-transcript`, {
      method: "POST",
      headers: scopedHeaders(running, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        transcript: "synthetic transcript",
        project_id: "synthetic-project",
      }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.transcript, "synthetic transcript");
    assert.equal(result.tasks.length, 1);
    assert.equal(result.base_version, 7);
    assert.equal(received.apiKey, "synthetic-saved-organize-key");
    assert.equal(received.transcript, "synthetic transcript");
    assert.equal(received.projectId, "synthetic-project");
  } finally {
    await running.close();
  }
});

test("voice route passes only transient user configuration to the injected provider", async () => {
  const apiKey = "synthetic-browser-provider-key-0001";
  let received;
  const running = await startVoiceServer({
    organizeVoiceAudio: async (input) => {
      received = input;
      return {
        transcript: "synthetic transcript",
        tasks: [{ title: "Synthetic task", next_action: "Review it", planned_date: null }],
        questions: [],
      };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize`, {
      method: "POST",
      headers: scopedHeaders(running, { "X-Voice-API-Key": apiKey }),
      body: voiceForm(),
    });
    assert.equal(response.status, 200);
    assert.equal(received.apiKey, apiKey);
    assert.equal(received.baseUrl, "https://api.synthetic-provider.example");
    assert.equal(received.model, "synthetic-model");
    assert.equal(received.transcriptionMode, "compatible");
    assert.equal(received.transcriptionModel, "synthetic-speech-model");
    assert.ok(received.audio.length > 0);
    const body = await response.text();
    assert.match(body, /synthetic transcript/);
    assert.equal(body.includes(apiKey), false);
    assert.equal(response.url.includes(apiKey), false);
  } finally {
    await running.close();
  }
});

test("transcription can use a separate key, while omission shares the organizer key", async () => {
  let received;
  const running = await startVoiceServer({
    organizeVoiceAudio: async (input) => {
      received = input;
      return { transcript: "synthetic", tasks: [], questions: [] };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize`, {
      method: "POST",
      headers: scopedHeaders(running, {
        "X-Voice-API-Key": "synthetic-organize-key-00000001",
        "X-Voice-Transcription-Key": "synthetic-transcribe-key-000002",
      }),
      body: voiceForm(),
    });
    assert.equal(response.status, 200);
    assert.equal(received.transcriptionApiKey, "synthetic-transcribe-key-000002");
  } finally {
    await running.close();
  }
});

test("model-list proxy uses the submitted endpoint and key without returning the key", async () => {
  const apiKey = "synthetic-model-list-key-000001";
  let received;
  const running = await startVoiceServer({
    listProviderModels: async (input) => {
      received = input;
      return ["private-model-one", "private-model-two"];
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/provider/models`, {
      method: "POST",
      headers: scopedHeaders(running, {
        "Content-Type": "application/json",
        "X-Voice-API-Key": apiKey,
      }),
      body: JSON.stringify({ base_url: "https://api.synthetic-provider.example" }),
    });
    assert.equal(response.status, 200);
    assert.equal(received.apiKey, apiKey);
    assert.equal(received.baseUrl, "https://api.synthetic-provider.example");
    assert.deepEqual((await response.json()).models, ["private-model-one", "private-model-two"]);
    assert.equal(response.url.includes(apiKey), false);
  } finally {
    await running.close();
  }
});

test("unsafe custom endpoint is rejected before any provider request", async () => {
  let providerCalls = 0;
  const running = await startVoiceServer({
    isSafeProviderBaseUrl: async () => false,
    listProviderModels: async () => {
      providerCalls += 1;
      return [];
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/provider/models`, {
      method: "POST",
      headers: scopedHeaders(running, {
        "Content-Type": "application/json",
        "X-Voice-API-Key": "synthetic-model-list-key-000001",
      }),
      body: JSON.stringify({ base_url: "https://private.synthetic.example" }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "PROVIDER_URL_UNSAFE");
    assert.equal(providerCalls, 0);
  } finally {
    await running.close();
  }
});

test("account settings endpoints require authentication and return no key material", async () => {
  const apiKey = "synthetic-key-must-never-return";
  const calls = [];
  const savedMetadata = {
    baseUrl: "https://api.synthetic-provider.example/v1",
    model: "synthetic-model",
    transcriptionMode: "compatible",
    transcriptionBaseUrl: "",
    transcriptionModel: "synthetic-speech",
    separateTranscription: false,
    shareTranscriptionKey: true,
    apiKeyConfigured: true,
    transcriptionApiKeyConfigured: false,
  };
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async (ownerId) => {
        calls.push(["get", ownerId]);
        return savedMetadata;
      },
      save: async (ownerId, input) => {
        calls.push(["save", ownerId, input]);
        return savedMetadata;
      },
      delete: async (ownerId) => { calls.push(["delete", ownerId]); },
      load: async () => null,
    },
  });
  try {
    const unauthenticated = await fetch(`${running.base}/api/voice/settings`);
    assert.equal(unauthenticated.status, 401);
    const unauthenticatedWrite = await fetch(`${running.base}/api/voice/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "synthetic" }),
    });
    const unauthenticatedDelete = await fetch(`${running.base}/api/voice/settings`, { method: "DELETE" });
    assert.equal(unauthenticatedWrite.status, 401);
    assert.equal(unauthenticatedDelete.status, 401);
    assert.equal(calls.length, 0);

    const saveResponse = await fetch(`${running.base}/api/voice/settings`, {
      method: "PUT",
      headers: scopedHeaders(running, {
        "Content-Type": "application/json",
        "X-Voice-API-Key": apiKey,
      }),
      body: JSON.stringify({
        base_url: "https://api.synthetic-provider.example",
        model: "synthetic-model",
        transcription_mode: "compatible",
        transcription_base_url: "",
        transcription_model: "synthetic-speech",
        separate_transcription: false,
        share_transcription_key: true,
      }),
    });
    assert.equal(saveResponse.status, 200);
    const responseText = await saveResponse.text();
    assert.equal(responseText.includes(apiKey), false);
    assert.equal(responseText.includes("encryptedApiKey"), false);
    assert.deepEqual(calls[0][2], {
      apiKey,
      baseUrl: "https://api.synthetic-provider.example",
      model: "synthetic-model",
      transcriptionMode: "compatible",
      transcriptionBaseUrl: "",
      transcriptionModel: "synthetic-speech",
      separateTranscription: false,
      shareTranscriptionKey: true,
    });

    const getResponse = await fetch(`${running.base}/api/voice/settings`, {
      headers: scopedHeaders(running),
    });
    assert.deepEqual((await getResponse.json()).settings, savedMetadata);
    assert.equal(calls[1][1], running.ownerId);

    const deleteResponse = await fetch(`${running.base}/api/voice/settings`, {
      method: "DELETE",
      headers: scopedHeaders(running),
    });
    assert.equal(deleteResponse.status, 204);
    assert.deepEqual(calls[2], ["delete", running.ownerId]);
  } finally {
    await running.close();
  }
});

test("model connectivity can use saved key but never saves the submitted endpoint", async () => {
  const apiKey = "synthetic-saved-key-used-once";
  let modelCall;
  let saveCalls = 0;
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { saveCalls += 1; throw new Error("not expected"); },
      delete: async () => {},
      load: async () => ({
        apiKey,
        baseUrl: "https://old.synthetic-provider.example/v1",
        model: "saved-model",
        transcriptionMode: "compatible",
        transcriptionApiKey: "",
        transcriptionBaseUrl: "",
        transcriptionModel: "saved-speech",
        separateTranscription: false,
        shareTranscriptionKey: true,
      }),
    },
    listProviderModels: async (input) => {
      modelCall = input;
      return ["synthetic-model"];
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/provider/models`, {
      method: "POST",
      headers: scopedHeaders(running, { "Content-Type": "application/json" }),
      body: JSON.stringify({ base_url: "https://submitted.synthetic-provider.example", use_saved_key: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(modelCall.apiKey, apiKey);
    assert.equal(modelCall.baseUrl, "https://submitted.synthetic-provider.example");
    assert.equal(saveCalls, 0);
    assert.equal((await response.text()).includes(apiKey), false);
  } finally {
    await running.close();
  }
});

test("organize uses the authenticated account's saved configuration when no browser key is sent", async () => {
  let received;
  const apiKey = "synthetic-encrypted-at-rest-key";
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async (ownerId) => {
        assert.equal(ownerId, running.ownerId);
        return {
          apiKey,
          baseUrl: "https://saved.synthetic-provider.example/v1",
          model: "saved-organize-model",
          transcriptionMode: "compatible",
          transcriptionApiKey: "synthetic-separate-transcription-key",
          transcriptionBaseUrl: "https://saved-speech.synthetic-provider.example/v1",
          transcriptionModel: "saved-speech-model",
          separateTranscription: true,
          shareTranscriptionKey: false,
        };
      },
    },
    organizeVoiceAudio: async (input) => {
      received = input;
      return { transcript: "synthetic", tasks: [], questions: [] };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize`, {
      method: "POST",
      headers: scopedHeaders(running),
      body: voiceForm(),
    });
    assert.equal(response.status, 200);
    assert.equal(received.apiKey, apiKey);
    assert.equal(received.baseUrl, "https://saved.synthetic-provider.example/v1");
    assert.equal(received.model, "saved-organize-model");
    assert.equal(received.transcriptionApiKey, "synthetic-separate-transcription-key");
    assert.equal(received.transcriptionBaseUrl, "https://saved-speech.synthetic-provider.example/v1");
    const responseText = await response.text();
    assert.equal(responseText.includes(apiKey), false);
  } finally {
    await running.close();
  }
});

test("organize accepts an account setting that explicitly shares the organizer key for transcription", async () => {
  let received;
  const running = await startVoiceServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async () => ({
        apiKey: "synthetic-shared-provider-key",
        baseUrl: "https://saved.synthetic-provider.example/v1",
        model: "saved-organize-model",
        transcriptionMode: "compatible",
        transcriptionApiKey: "",
        transcriptionBaseUrl: "",
        transcriptionModel: "saved-speech-model",
        separateTranscription: false,
        shareTranscriptionKey: true,
      }),
    },
    organizeVoiceAudio: async (input) => {
      received = input;
      return { transcript: "synthetic", tasks: [], questions: [] };
    },
  });
  try {
    const response = await fetch(`${running.base}/api/voice/organize`, {
      method: "POST",
      headers: scopedHeaders(running),
      body: voiceForm(),
    });
    assert.equal(response.status, 200);
    assert.equal(received.apiKey, "synthetic-shared-provider-key");
    assert.equal("transcriptionApiKey" in received, false);
  } finally {
    await running.close();
  }
});
