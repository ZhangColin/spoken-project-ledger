import assert from "node:assert/strict";
import { test } from "node:test";

const { recognizeIntakeImage } = await import("../src/lib/image-recognition-service.ts");
const apiKey = "synthetic-image-provider-key";
const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const recognitionPayload = {
  fields: {
    title: "核对图片中的采购清单",
    classification: "new_task",
    item_type: "task",
    status: "todo",
    event_status: "planned",
    date: "",
    time: "",
    location: "",
    next_action: "确认图片中列出的物品",
  },
  questions: ["图片中的数量是否需要复核？"],
};

test("image recognition uses the supplied saved BYOK endpoint, model, and image without returning the key", async () => {
  const calls = [];
  const result = await recognizeIntakeImage({
    apiKey,
    baseUrl: "https://vision.synthetic-provider.example/v1",
    model: "synthetic-vision-model",
    mimeType: "image/png",
    image,
    note: "合成补充说明",
    fetcher: async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(recognitionPayload) } }],
      });
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://vision.synthetic-provider.example/v1/chat/completions");
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${apiKey}`);
  const request = JSON.parse(calls[0].init.body);
  assert.equal(request.model, "synthetic-vision-model");
  assert.equal(request.messages[1].content[0].text.includes("合成补充说明"), true);
  assert.equal(request.messages[1].content[1].image_url.url, `data:image/png;base64,${image.toString("base64")}`);
  assert.deepEqual(result.fields, {
    ...recognitionPayload.fields,
    project_id: "",
    target_task_id: "",
    action: "inspect",
    uncertainties_confirmed: false,
  });
  assert.equal(result.provider, "vision.synthetic-provider.example");
  assert.equal(result.model, "synthetic-vision-model");
  assert.equal(JSON.stringify(result).includes(apiKey), false);
});

test("DeepSeek image request disables thinking only for the official DeepSeek endpoint", async () => {
  let request;
  await recognizeIntakeImage({
    apiKey,
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    mimeType: "image/png",
    image,
    note: "",
    fetcher: async (_url, init) => {
      request = JSON.parse(init.body);
      return Response.json({
        choices: [{ message: { content: JSON.stringify(recognitionPayload) } }],
      });
    },
  });
  assert.deepEqual(request.thinking, { type: "disabled" });
});

test("unsupported image-model responses fail clearly without retrying another key or model", async () => {
  let calls = 0;
  await assert.rejects(
    () => recognizeIntakeImage({
      apiKey,
      baseUrl: "https://vision.synthetic-provider.example",
      model: "synthetic-text-only-model",
      mimeType: "image/png",
      image,
      note: "",
      fetcher: async () => {
        calls += 1;
        return new Response("synthetic provider error body", { status: 400 });
      },
    }),
    (error) => error.code === "VISION_MODEL_UNSUPPORTED" &&
      /确认模型支持看图/.test(error.message) &&
      !error.message.includes(apiKey) &&
      !error.message.includes("synthetic provider error body"),
  );
  assert.equal(calls, 1);
});

test("missing BYOK fails before any image-provider request", async () => {
  let calls = 0;
  await assert.rejects(
    () => recognizeIntakeImage({
      apiKey: "",
      baseUrl: "https://vision.synthetic-provider.example",
      model: "synthetic-vision-model",
      mimeType: "image/png",
      image,
      note: "",
      fetcher: async () => {
        calls += 1;
        return Response.json({});
      },
    }),
    (error) => error.code === "VOICE_CONFIG_REQUIRED" && /没有服务端备用密钥/.test(error.message),
  );
  assert.equal(calls, 0);
});

test("image recognition ignores reasoning and rejects unusable final output safely", async () => {
  let calls = 0;
  await assert.rejects(
    () => recognizeIntakeImage({
      apiKey,
      baseUrl: "https://vision.synthetic-provider.example",
      model: "synthetic-vision-model",
      mimeType: "image/png",
      image,
      note: "",
      fetcher: async () => {
        calls += 1;
        return Response.json({
          choices: [{
            message: {
              reasoning_content: "synthetic reasoning",
              content: "not JSON synthetic model output",
            },
          }],
        });
      },
    }),
    (error) => error.code === "VISION_RESULT_INVALID" &&
      /没有返回可用的事项 JSON/.test(error.message) &&
      !error.message.includes("synthetic reasoning") &&
      !error.message.includes("not JSON synthetic model output"),
  );
  assert.equal(calls, 1);
});
