import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAuthService } from "./app-auth-test-support.mjs";

process.env.LOG_LEVEL = "silent";
process.env.DATABASE_URL ||= "postgresql://synthetic:synthetic@127.0.0.1:1/synthetic_test";

const [{ createApp }, { createIntakeRouter }, { getAccountScope }] = await Promise.all([
  import("../src/app.ts"),
  import("../src/routes/intake.ts"),
  import("../src/lib/auth.ts"),
]);

const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const savedKey = "synthetic-owner-image-key";
const savedSettings = {
  apiKey: savedKey,
  baseUrl: "https://vision.synthetic-provider.example/v1",
  model: "synthetic-vision-model",
  transcriptionMode: "compatible",
  transcriptionApiKey: "",
  transcriptionBaseUrl: "",
  transcriptionModel: "",
  separateTranscription: false,
  shareTranscriptionKey: true,
};
const recognition = {
  fields: {
    title: "合成图片事项",
    classification: "new_task",
    item_type: "task",
    status: "todo",
    event_status: "planned",
    date: "",
    time: "",
    location: "",
    project_id: "",
    next_action: "核对合成资料",
    target_task_id: "",
    action: "inspect",
    uncertainties_confirmed: false,
  },
  classification: "new_task",
  questions: [],
  recognized: true,
  provider: "vision.synthetic-provider.example",
  model: "synthetic-vision-model",
};

async function startIntakeServer(overrides = {}) {
  const auth = createMemoryAuthService();
  const ownerId = auth.ownerId;
  const router = createIntakeRouter({
    ensureAccount: async () => {},
    isSafeProviderBaseUrl: async () => true,
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async () => null,
    },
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

function form() {
  const body = new FormData();
  body.append("image", new Blob([image], { type: "image/png" }), "synthetic.png");
  body.append("note", "合成说明");
  body.append("request_id", "synthetic-recognition-1");
  return body;
}

function headers(running) {
  return {
    Cookie: running.cookie,
    Origin: running.base,
    "X-Ledger-Account-Scope": running.scope,
  };
}

test("unauthenticated image recognition is rejected before reading account settings or calling a provider", async () => {
  let settingsReads = 0;
  let providerCalls = 0;
  const running = await startIntakeServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async () => { settingsReads += 1; return savedSettings; },
    },
    recognizeImage: async () => { providerCalls += 1; return recognition; },
  });
  try {
    const response = await fetch(`${running.base}/api/intake/recognize`, {
      method: "POST",
      body: form(),
    });
    assert.equal(response.status, 401);
    assert.equal(settingsReads, 0);
    assert.equal(providerCalls, 0);
  } finally {
    await running.close();
  }
});

test("missing account BYOK fails closed and does not call image recognition", async () => {
  let providerCalls = 0;
  const running = await startIntakeServer({
    voiceSettings: {
      getMetadata: async () => null,
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async (ownerId) => {
        assert.equal(ownerId, running.ownerId);
        return null;
      },
    },
    recognizeImage: async () => { providerCalls += 1; return recognition; },
  });
  try {
    const response = await fetch(`${running.base}/api/intake/recognize`, {
      method: "POST",
      headers: headers(running),
      body: form(),
    });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error, "VOICE_CONFIG_REQUIRED");
    assert.match(body.message, /没有服务端备用密钥/);
    assert.equal(providerCalls, 0);
  } finally {
    await running.close();
  }
});

test("authenticated image recognition uses that owner's saved BYOK and returns no key material", async () => {
  const calls = [];
  const running = await startIntakeServer({
    voiceSettings: {
      getMetadata: async (ownerId) => {
        assert.equal(ownerId, running.ownerId);
        return {
          baseUrl: savedSettings.baseUrl,
          model: savedSettings.model,
          transcriptionMode: savedSettings.transcriptionMode,
          transcriptionBaseUrl: "",
          transcriptionModel: "",
          separateTranscription: false,
          shareTranscriptionKey: true,
          apiKeyConfigured: true,
          transcriptionApiKeyConfigured: false,
        };
      },
      save: async () => { throw new Error("not expected"); },
      delete: async () => {},
      load: async (ownerId) => {
        assert.equal(ownerId, running.ownerId);
        return savedSettings;
      },
    },
    recognizeImage: async (input) => {
      calls.push(input);
      return recognition;
    },
  });
  try {
    const capabilities = await fetch(`${running.base}/api/intake/capabilities`, {
      headers: headers(running),
    });
    assert.equal(capabilities.status, 200);
    const capabilityBody = await capabilities.json();
    assert.equal(capabilityBody.vision.enabled, true);
    assert.equal(capabilityBody.vision.provider, "vision.synthetic-provider.example");
    assert.equal(capabilityBody.vision.model, "synthetic-vision-model");
    assert.equal(JSON.stringify(capabilityBody).includes(savedKey), false);

    const response = await fetch(`${running.base}/api/intake/recognize`, {
      method: "POST",
      headers: headers(running),
      body: form(),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, recognition);
    assert.equal(JSON.stringify(body).includes(savedKey), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].apiKey, savedKey);
    assert.equal(calls[0].baseUrl, savedSettings.baseUrl);
    assert.equal(calls[0].model, savedSettings.model);
    assert.equal(calls[0].note, "合成说明");
    assert.deepEqual(calls[0].image, image);
  } finally {
    await running.close();
  }
});
