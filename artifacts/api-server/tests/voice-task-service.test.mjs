import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError } from "../src/lib/ledger-domain/model.ts";
import {
  listProviderModels,
  normalizeProviderBaseUrl,
  organizeVoiceAudio,
  transcribeVoiceAudio,
} from "../src/lib/voice-task-service.ts";

const syntheticLedger = {
  projects: [{ id: "synthetic-project", name: "Synthetic project", status: "active" }],
  tasks: [
    { id: "existing-1", title: "整理会议记录", status: "todo" },
    { id: "completed-1", title: "完成旧任务", status: "done" },
  ],
};

const config = {
  apiKey: "synthetic-user-provider-key-only",
  baseUrl: "https://api.synthetic-provider.example",
  model: "private-model-alpha",
  transcriptionMode: "compatible",
  transcriptionModel: "speech-model-beta",
};

function syntheticWav({ duration = 1, sampleRate = 16_000 } = {}) {
  const dataLength = duration * sampleRate * 2;
  const wav = Buffer.alloc(44 + dataLength);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataLength, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataLength, 40);
  return wav;
}

function fakeCompatibleProviderFetch({ transcript = "明天整理会议记录，再提交安全测试。" } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${config.apiKey}`);
    if (url.endsWith("/audio/transcriptions")) {
      assert.equal(init.body.get("model"), config.transcriptionModel);
      assert.equal(init.body.get("response_format"), "json");
      return Response.json({ text: transcript });
    }
    assert.equal(url, `${config.baseUrl}/v1/chat/completions`);
    const request = JSON.parse(init.body);
    assert.equal(request.model, config.model);
    assert.equal(request.max_tokens, 4096);
    assert.equal("thinking" in request, false);
    assert.match(request.messages[0].content, /原始 JSON 对象/);
    assert.match(request.messages[0].content, /按转写中明确布置的任务条数一条对应一条/);
    assert.match(request.messages[0].content, /title 字符串、next_action 字符串、planned_date 字符串或 null/);
    assert.equal("response_format" in request, false);
    assert.match(request.messages[1].content, /整理会议记录/);
    assert.doesNotMatch(request.messages[1].content, /existing-1|Synthetic project/);
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            tasks: [
              { title: "整理会议记录", next_action: "检查记录并提交", planned_date: "2026-12-01" },
              { title: "提交安全测试", next_action: "运行安全测试", planned_date: null },
            ],
            questions: ["请确认任务先后顺序。"],
          }),
        },
      }],
    });
  };
  return { fetcher, calls };
}

function fakeOrganizeFetch({
  content,
  reasoningContent,
  finishReason = "stop",
  transcript = "synthetic transcript",
} = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/audio/transcriptions")) {
      return Response.json({ text: transcript });
    }
    return Response.json({
      choices: [{
        finish_reason: finishReason,
        message: {
          ...(content !== undefined ? { content } : {}),
          ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
        },
      }],
    });
  };
  return { fetcher, calls };
}

async function organizeWithSyntheticAnswer(answerOptions) {
  const fake = fakeOrganizeFetch(answerOptions);
  const isDeepSeek = answerOptions.baseUrl === "https://api.deepseek.com";
  const result = await organizeVoiceAudio({
    ...config,
    ...(isDeepSeek ? { baseUrl: answerOptions.baseUrl, transcriptionBaseUrl: config.baseUrl } : {}),
    ...(answerOptions.model ? { model: answerOptions.model } : {}),
    audio: Buffer.from("synthetic audio bytes"),
    mimeType: "audio/webm",
    transcript: answerOptions.transcript ?? "synthetic transcript",
    projectId: "synthetic-project",
    ledger: syntheticLedger,
    fetcher: fake.fetcher,
  });
  return { ...fake, result };
}

test("normalizes a root or versioned provider base without locking a vendor", () => {
  assert.equal(normalizeProviderBaseUrl("https://api.synthetic-provider.example"), "https://api.synthetic-provider.example/v1");
  assert.equal(normalizeProviderBaseUrl("https://api.synthetic-provider.example/v1/"), "https://api.synthetic-provider.example/v1");
  assert.throws(
    () => normalizeProviderBaseUrl("http://127.0.0.1:8080/v1"),
    (error) => error instanceof AppError && error.code === "PROVIDER_URL_INVALID",
  );
});

test("model connectivity test uses the submitted non-OpenAI endpoint and transient credential", async () => {
  let call;
  const models = await listProviderModels({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    fetcher: async (url, init) => {
      call = { url, init };
      return Response.json({ data: [{ id: "private-model-alpha" }, { id: "speech-model-beta" }] });
    },
  });
  assert.equal(call.url, `${config.baseUrl}/v1/models`);
  assert.equal(call.init.method, "GET");
  assert.equal(new Headers(call.init.headers).get("authorization"), `Bearer ${config.apiKey}`);
  assert.equal(call.init.redirect, "error");
  assert.deepEqual(models, ["private-model-alpha", "speech-model-beta"]);
});

test("standalone transcription returns text with one mocked provider request and no organizer call", async () => {
  const calls = [];
  const transcript = await transcribeVoiceAudio({
    ...config,
    audio: Buffer.from("synthetic audio bytes"),
    mimeType: "audio/webm",
    fetcher: async (url, init) => {
      calls.push({ url, init });
      assert.equal(url, `${config.baseUrl}/v1/audio/transcriptions`);
      assert.equal(init.method, "POST");
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${config.apiKey}`);
      return Response.json({ text: "synthetic note text" });
    },
  });
  assert.equal(transcript, "synthetic note text");
  assert.equal(calls.length, 1);
  assert.equal(calls.some((call) => call.url.endsWith("/chat/completions")), false);
});

test("standalone DeepSeek transcription uses its ASR endpoint only", async () => {
  const calls = [];
  const transcript = await transcribeVoiceAudio({
    ...config,
    transcriptionMode: "deepseek-asr",
    audio: syntheticWav(),
    mimeType: "audio/wav",
    fetcher: async (url, init) => {
      calls.push({ url, init });
      assert.equal(url, "https://api.deepseek.com/v1/tools/asr");
      assert.equal(init.body.get("file").type, "audio/wav");
      return Response.json({ text: "synthetic DeepSeek transcript" });
    },
  });
  assert.equal(transcript, "synthetic DeepSeek transcript");
  assert.equal(calls.length, 1);
});

test("compatible transcription and organization use user-supplied endpoints and model names", async () => {
  const { fetcher, calls } = fakeCompatibleProviderFetch();
  const result = await organizeVoiceAudio({
    ...config,
    audio: Buffer.from("synthetic audio bytes"),
    mimeType: "audio/webm",
    projectId: "synthetic-project",
    ledger: syntheticLedger,
    fetcher,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${config.baseUrl}/v1/audio/transcriptions`);
  assert.equal(result.transcript, "明天整理会议记录，再提交安全测试。");
  assert.equal(result.tasks.length, 2);
  assert.equal(result.tasks[0].project_id, "synthetic-project");
  assert.deepEqual(result.tasks[0].possible_duplicates, ["整理会议记录"]);
  assert.deepEqual(result.tasks[1].possible_duplicates, []);
  assert.deepEqual(result.questions, ["请确认任务先后顺序。"]);
});

test("DeepSeek ASR uses its documented endpoint and never falls back to compatible transcription", async () => {
  const calls = [];
  const result = await organizeVoiceAudio({
    ...config,
    transcriptionMode: "deepseek-asr",
    audio: syntheticWav(),
    mimeType: "audio/wav",
    projectId: "synthetic-project",
    ledger: syntheticLedger,
    fetcher: async (url, init) => {
      calls.push({ url, init });
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${config.apiKey}`);
      if (url === "https://api.deepseek.com/v1/tools/asr") {
        assert.equal(init.body.has("model"), false);
        assert.equal(init.body.get("file").type, "audio/wav");
        return Response.json({ text: "synthetic transcript" });
      }
      assert.equal(url, `${config.baseUrl}/v1/chat/completions`);
      return Response.json({
        choices: [{
          message: { content: JSON.stringify({ tasks: [], questions: [] }) },
        }],
      });
    },
  });
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/asr");
  assert.equal(calls[1].url, `${config.baseUrl}/v1/chat/completions`);
  assert.equal(result.transcript, "synthetic transcript");
});

test("DeepSeek organize disables thinking and accepts final JSON without using reasoning content", async () => {
  const validJson = JSON.stringify({
    tasks: [{ title: "整理合成记录", next_action: "核对记录", planned_date: null }],
    questions: [],
  });
  const { calls, result } = await organizeWithSyntheticAnswer({
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    content: validJson,
    reasoningContent: "synthetic reasoning must never become a draft",
  });
  assert.equal(calls[1].url, "https://api.deepseek.com/v1/chat/completions");
  const request = JSON.parse(calls[1].init.body);
  assert.equal(request.model, "deepseek-flash");
  assert.equal(request.thinking.type, "disabled");
  assert.equal(request.max_tokens, 4096);
  assert.equal(result.tasks[0].title, "整理合成记录");
  assert.deepEqual(result.questions, []);
});

test("organize extracts JSON surrounded by short explanation and markdown fences", async () => {
  const { result } = await organizeWithSyntheticAnswer({
    content: "整理结果如下：\n```json\n{\"tasks\":[{\"title\":\"核对清单\",\"next_action\":\"检查项目清单\"}]}\n```\n以上为草稿。",
  });
  assert.equal(result.tasks[0].title, "核对清单");
  assert.equal(result.tasks[0].planned_date, null);
  assert.deepEqual(result.questions, []);
});

test("organize joins text fragments from a content parts array", async () => {
  const { result } = await organizeWithSyntheticAnswer({
    content: [
      { type: "text", text: "{\"tasks\":[{\"title\":\"整理片段\",\"next_action\":\"核对内容\",\"planned_date\":\"\"}]," },
      { type: "text", text: "\"questions\":[]}" },
    ],
  });
  assert.equal(result.tasks[0].planned_date, null);
});

test("organize normalizes null or missing questions and a single task object", async () => {
  for (const payload of [
    {
      tasks: {
        title: "整理口述事项",
        planned_date: null,
      },
      questions: null,
    },
    {
      tasks: {
        title: "核对已有记录",
        planned_date: "",
      },
    },
    {
      tasks: [
        { title: "汇总讨论内容" },
        { title: "确认后续安排", next_action: null, planned_date: null },
        { title: "整理资料", next_action: "检查资料", planned_date: "" },
        { title: "核对清单", next_action: "   " },
      ],
      questions: null,
    },
  ]) {
    const { result } = await organizeWithSyntheticAnswer({
      content: JSON.stringify(payload),
    });
    assert.deepEqual(result.questions, []);
    assert.equal(result.tasks.length, payload.tasks.length ?? 1);
    for (const task of result.tasks) {
      assert.equal(task.planned_date, null);
      if (task.title === "整理口述事项" || task.title === "核对已有记录" ||
          task.title === "汇总讨论内容" || task.title === "确认后续安排" ||
          task.title === "核对清单") {
        assert.equal(task.next_action, task.title);
      }
    }
  }
});

test("organize accepts task collection aliases and Chinese question keys", async () => {
  const cases = [
    {
      payload: {
        任务: [{ 标题: "整理采购记录", 下一步: "核对数量" }],
        问题: "请确认采购批次。",
      },
      title: "整理采购记录",
      questions: ["请确认采购批次。"],
    },
    {
      payload: {
        todos: { title: "更新库存清单" },
        questions: [{ question: "是否需要通知仓库？" }, { text: "需要补充哪些数量？" }],
      },
      title: "更新库存清单",
      questions: ["是否需要通知仓库？", "需要补充哪些数量？"],
    },
    {
      payload: {
        items: [{ title: "归档收据" }],
        问题: [{ 问题: "收据归到哪个月份？" }],
      },
      title: "归档收据",
      questions: ["收据归到哪个月份？"],
    },
    {
      payload: { 待办: [], 问题: null },
      title: null,
      questions: [],
    },
  ];

  for (const { payload, title, questions } of cases) {
    const { result } = await organizeWithSyntheticAnswer({ content: JSON.stringify(payload) });
    assert.equal(result.tasks[0]?.title ?? null, title);
    assert.deepEqual(result.questions, questions);
  }
});

test("organize accepts a provider text object and keeps an empty task result usable", async () => {
  const content = JSON.stringify({ tasks: [], questions: null });
  const { result } = await organizeWithSyntheticAnswer({
    content: { type: "text", text: content },
  });
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(result.questions, []);
});

test("organize normalizes common task aliases, scalar text, and unrecognized dates", async () => {
  const { result } = await organizeWithSyntheticAnswer({
    content: JSON.stringify({
      tasks: [
        "把会议纪要发给团队",
        { 标题: "整理采购清单", 下一步: 23, 计划日期: "明天" },
        { taskTitle: 42, nextAction: 7, plannedDate: "2026/11/26" },
        { 任务: { 标题: "核对到货数量", 下一步: "检查签收单", 计划日期: "2026-11-26" } },
        { title: "联系供应商", next_action: "", planned_date: "2026-02-30" },
      ],
      questions: [],
    }),
  });
  assert.deepEqual(result.tasks.map(({ title, next_action, planned_date }) => ({
    title,
    next_action,
    planned_date,
  })), [
    { title: "把会议纪要发给团队", next_action: "把会议纪要发给团队", planned_date: null },
    { title: "整理采购清单", next_action: "23", planned_date: null },
    { title: "42", next_action: "7", planned_date: null },
    { title: "核对到货数量", next_action: "检查签收单", planned_date: "2026-11-26" },
    { title: "联系供应商", next_action: "联系供应商", planned_date: null },
  ]);
});

test("organize fails only when every task entry lacks a usable title", async () => {
  for (const payload of [
    { tasks: [{ 标题: "   ", title: {} }], questions: [] },
    { tasks: [17, null, { title: { unusable: true } }], questions: [] },
  ]) {
    await assert.rejects(
      () => organizeWithSyntheticAnswer({ content: JSON.stringify(payload) }),
      (error) => error instanceof AppError &&
        error.code === "VOICE_INVALID_DRAFT" &&
        /任务均缺少可用标题/.test(error.message),
    );
  }
});

test("organize flattens structured next actions, falls back to title, and truncates long fields", async () => {
  const longTitle = "超长任务".repeat(100);
  const { result } = await organizeWithSyntheticAnswer({
    content: JSON.stringify({
      tasks: [
        { title: "第一项", next_action: ["先核对", { step: "再提交" }] },
        { title: "第二项", next_action: { unexpected: true } },
        { title: longTitle, next_action: ["下一步".repeat(500)] },
        { title: { unusable: true }, next_action: "缺少标题应跳过" },
      ],
      questions: [],
    }),
  });
  assert.equal(result.tasks.length, 3);
  assert.equal(result.tasks[0].next_action, "先核对；再提交");
  assert.equal(result.tasks[1].next_action, "第二项");
  assert.equal(result.tasks[2].title.length, 300);
  assert.equal(result.tasks[2].next_action.length, 1000);
});

test("the provided two-task transcript yields two drafts despite a malformed extra entry", async () => {
  const transcript = "我们先布置两条任务。第一条任务是把To Do Check这个网站实现手机端能使用，按住语音。能识别，然后AI能整理变成。一条任务，这个模式能走通。第二个任务是把。呢。这个怎么用好AI？这个网站上面呢，很消耗流量，和很消耗储存";
  const { calls, result } = await organizeWithSyntheticAnswer({
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    transcript,
    reasoningContent: "synthetic reasoning must not be used as a draft",
    content: [
      "```json",
      JSON.stringify({
        任务: [
          {
            标题: "实现 To Do Check 手机端按住说话、识别和 AI 整理流程",
            下一步: ["补齐手机端按住语音", { step: "验证识别和整理流程" }],
          },
          {
            title: "梳理并优化网站流量与存储消耗",
            nextAction: { steps: ["检查流量来源", "检查存储占用"] },
          },
          { title: { unusable: true }, next_action: ["应跳过的坏条目"] },
        ],
        问题: [{ text: "流量和存储优化的优先顺序是什么？" }],
      }),
      "```",
    ].join("\n"),
  });
  const organizeRequest = JSON.parse(calls[1].init.body);
  assert.match(organizeRequest.messages[1].content, new RegExp(transcript.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(result.tasks.length, 2);
  assert.equal(result.tasks[0].title, "实现 To Do Check 手机端按住说话、识别和 AI 整理流程");
  assert.equal(result.tasks[0].next_action, "补齐手机端按住语音；验证识别和整理流程");
  assert.equal(result.tasks[0].planned_date, null);
  assert.equal(result.tasks[1].title, "梳理并优化网站流量与存储消耗");
  assert.equal(result.tasks[1].next_action, "检查流量来源；检查存储占用");
  assert.equal(result.tasks[1].planned_date, null);
  assert.deepEqual(result.questions, ["流量和存储优化的优先顺序是什么？"]);
});

test("organize retries later JSON candidates after an unusable candidate", async () => {
  const { result } = await organizeWithSyntheticAnswer({
    content: [
      "{\"tasks\":[{\"title\":\"\",\"next_action\":\"无效候选\"}],\"questions\":[]}",
      "整理结果：",
      "{\"tasks\":{\"title\":\"可用口述事项\",\"planned_date\":null},\"questions\":null}",
    ].join("\n"),
  });
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].title, "可用口述事项");
  assert.equal(result.tasks[0].next_action, "可用口述事项");
  assert.equal(result.tasks[0].planned_date, null);
  assert.deepEqual(result.questions, []);
});

test("organize fails closed with distinct safe messages for reasoning-only, truncation, and invalid output", async () => {
  const cases = [
    {
      options: { content: null, reasoningContent: "synthetic only reasoning" },
      message: /只返回了推理内容/,
    },
    {
      options: { content: "{\"tasks\":[", finishReason: "length" },
      message: /输出被截断/,
    },
    {
      options: { content: "   " },
      message: /没有返回最终答案/,
    },
    {
      options: { content: "{\"tasks\":[{\"title\":\"unfinished\"" },
      message: /输出似乎被截断/,
    },
    {
      options: { content: "这不是 JSON" },
      message: /不是可用的 JSON/,
    },
    {
      options: { content: "{\"tasks\":[{\"title\":\"\",\"next_action\":\"unfinished schema\"}],\"questions\":[]}" },
      message: /任务均缺少可用标题/,
    },
    {
      options: { content: "{\"tasks\":\"not a task\",\"questions\":null}" },
      message: /tasks 或 questions 字段不符合要求/,
    },
    {
      options: { content: "{\"unexpected\":\"shape\"}" },
      message: /缺少可识别的任务和问题字段/,
    },
    {
      options: { content: "{\"tasks\":[],\"questions\":[{\"unexpected\":\"shape\"}]}" },
      message: /tasks 或 questions 字段不符合要求/,
    },
    {
      options: { content: "{\"tasks\":[{\"title\":{\"unusable\":true},\"next_action\":\"bad\"}],\"questions\":[]}" },
      message: /任务均缺少可用标题/,
    },
  ];
  for (const { options, message } of cases) {
    await assert.rejects(
      () => organizeWithSyntheticAnswer(options),
      (error) => error instanceof AppError &&
        error.code === "VOICE_INVALID_DRAFT" &&
        message.test(error.message) &&
        !error.message.includes("synthetic only reasoning"),
    );
  }
});

test("organize validation errors do not include model response text", async () => {
  const modelText = "synthetic-private-model-text";
  await assert.rejects(
    () => organizeWithSyntheticAnswer({
      content: JSON.stringify({
        tasks: [{ title: { private_value: modelText }, next_action: { unexpected: true }, planned_date: null }],
        questions: [],
      }),
    }),
    (error) => error instanceof AppError &&
      error.code === "VOICE_INVALID_DRAFT" &&
      error.message.includes("任务均缺少可用标题") &&
      !error.message.includes(modelText),
  );
});

test("non-DeepSeek compatible endpoints do not receive DeepSeek-only thinking options", async () => {
  const { calls } = await organizeWithSyntheticAnswer({
    content: "{\"tasks\":[],\"questions\":[]}",
  });
  const request = JSON.parse(calls[1].init.body);
  assert.equal("thinking" in request, false);
});

test("DeepSeek ASR rejects unsupported format and oversized WAV before any provider call", async () => {
  let calls = 0;
  for (const input of [
    { audio: Buffer.from("webm"), mimeType: "audio/webm" },
    { audio: Buffer.alloc(8 * 1024 * 1024 + 1), mimeType: "audio/wav" },
  ]) {
    await assert.rejects(
      () => organizeVoiceAudio({
        ...config,
        transcriptionMode: "deepseek-asr",
        ...input,
        projectId: "synthetic-project",
        ledger: syntheticLedger,
        fetcher: async () => { calls += 1; return Response.json({}); },
      }),
      (error) => error instanceof AppError && error.code === "DEEPSEEK_ASR_FORMAT_REQUIRED",
    );
  }
  assert.equal(calls, 0);
});

test("missing or malformed user configuration fails closed without a provider fallback", async () => {
  let calls = 0;
  for (const input of [
    { ...config, apiKey: "" },
    { ...config, apiKey: " " },
    { ...config, model: "" },
    { ...config, baseUrl: "http://api.synthetic-provider.example/v1" },
  ]) {
    await assert.rejects(
      () => organizeVoiceAudio({
        ...input,
        audio: Buffer.from("synthetic"),
        mimeType: "audio/webm",
        projectId: "synthetic-project",
        ledger: syntheticLedger,
        fetcher: async () => { calls += 1; return Response.json({}); },
      }),
      (error) => error instanceof AppError,
    );
  }
  assert.equal(calls, 0);
});

test("provider response and credential details are not copied into errors", async () => {
  const secretLike = "synthetic-private-response-material";
  await assert.rejects(
    () => listProviderModels({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      fetcher: async () => new Response(secretLike, { status: 401 }),
    }),
    (error) => error instanceof AppError &&
      error.code === "PROVIDER_AUTH_REJECTED" &&
      !error.message.includes(secretLike) &&
      !error.message.includes(config.apiKey),
  );
});
