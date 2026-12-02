import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { applyChanges, AppError } from "../src/lib/ledger-domain/model.ts";
import {
  MIN_VOICE_RECORDING_MS,
  PressAndHoldGesture,
  confirmedVoiceTaskDate,
  defaultVoiceDraftDate,
  normalizeVoiceOrganizeResponse,
  shouldSubmitVoiceRecording,
  voiceCaptureBlockReason,
  voiceTaskDestination,
} from "../../spoken-project-ledger/src/app/voice-capture-logic.ts";

const instant = "2026-06-10T08:00:00.000Z";

function emptySyntheticLedger() {
  return {
    projects: [{
      id: "synthetic-project",
      name: "Synthetic project",
      goal: "",
      status: "active",
      completion_rule: "Synthetic completion",
      external_links: [],
      version: 1,
      created_at: instant,
    }],
    tasks: [],
    documents: [],
    pending: [],
    settings: {
      timezone: "Asia/Shanghai",
      intervalHours: 2,
      workStart: "09:00",
      workEnd: "19:00",
      enabled: false,
    },
    reminderLog: [],
  };
}

test("confirmed voice draft becomes a to-do, can be completed and removed from active to-do groups", () => {
  const created = applyChanges(emptySyntheticLedger(), [{
    type: "create",
    id: "synthetic-voice-task",
    values: {
      project_id: "synthetic-project",
      title: "Synthetic task",
      next_action: "Review synthetic item",
      status: "todo",
      verification_state: "user_reported",
      source_ref: "Synthetic voice confirmation",
    },
  }], instant, instant);
  assert.equal(created.data.tasks[0].status, "todo");

  const completed = applyChanges(created.data, [{
    type: "update",
    id: "synthetic-voice-task",
    values: { status: "done" },
  }], "2026-06-10T08:05:00.000Z", "2026-06-10T08:05:00.000Z");
  assert.equal(completed.data.tasks[0].status, "done");
  assert.ok(completed.data.tasks[0].completed_at);
  assert.equal(completed.data.tasks.some((task) => ["todo", "doing", "blocked"].includes(task.status)), false);

  const removed = applyChanges(completed.data, [{
    type: "update",
    id: "synthetic-voice-task",
    values: { status: "cancelled" },
  }], "2026-06-10T08:06:00.000Z", "2026-06-10T08:06:00.000Z");
  assert.equal(removed.data.tasks[0].status, "cancelled");
  assert.equal(removed.data.tasks.some((task) => ["todo", "doing", "blocked"].includes(task.status)), false);
  assert.throws(
    () => applyChanges(removed.data, [{ type: "update", id: "missing", values: { status: "done" } }], instant, instant),
    (error) => error instanceof AppError && error.status === 404,
  );
});

test("voice confirmation still uses the existing save, idempotency, and read-back path", async () => {
  const voiceSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/voice-task-capture.tsx", import.meta.url),
    "utf8",
  );
  const ledgerSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/ledger-client.tsx", import.meta.url),
    "utf8",
  );
  assert.match(voiceSource, /AI整理建议，经本人确认新增/);
  assert.match(voiceSource, /await onConfirm\(\s*changes,\s*`语音转写/);
  assert.match(ledgerSource, /onConfirm=\{\(changes, rawText, baseVersion\) => saveChanges\(changes, rawText, baseVersion\)\}/);
  assert.match(ledgerSource, /function saveChanges\(/);
  assert.match(ledgerSource, /async function submitOperation\(/);
  assert.match(ledgerSource, /async function submitOperation\(request: OperationRequest, clearTextDraft = true\)/);
  assert.match(ledgerSource, /await verifyOperation\(request\.operation_id, response,ticket,clearTextDraft\)/);
  // A manual save (checkbox, editor, settings) must not wipe the dictation draft.
  assert.match(ledgerSource, /confirmed: true \}, false\);/);
  assert.match(ledgerSource, /status === "done" \? "todo" : "done"/);
  assert.match(ledgerSource, /"todo", "doing", "blocked"/);
  assert.match(ledgerSource, /onSessionExpired/);
  assert.doesNotMatch(ledgerSource, /href="\/sign-in"/);
});

test("the basic voice path transcribes, shows text, and saves raw_text with no task changes", async () => {
  const voiceSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/voice-task-capture.tsx", import.meta.url),
    "utf8",
  );
  const ledgerSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/ledger-client.tsx", import.meta.url),
    "utf8",
  );
  const receipt = await applyChanges(emptySyntheticLedger(), [], instant, instant);
  assert.equal(receipt.effective.length, 0);
  assert.equal(receipt.data.tasks.length, 0);
  assert.match(voiceSource, /fetch\("\/api\/voice\/transcribe"/);
  assert.match(voiceSource, /async function saveTranscript\(\)[\s\S]*await onConfirm\(\[\], transcript, baseVersion\)/);
  assert.match(voiceSource, /保存原文只写入操作记录，不新增待办/);
  assert.match(voiceSource, /可选：整理成待办/);
  assert.match(ledgerSource, /function saveChanges\([\s\S]*raw_text: raw, changes, confirmed: true/);
  assert.match(ledgerSource, /api<Receipt>\("\/api\/operations", request,ticket\.scope\)/);
  const ledgerStore = await readFile(
    new URL("../src/lib/ledger-store.ts", import.meta.url),
    "utf8",
  );
  assert.match(ledgerStore, /raw_text: request\.raw_text/);
});

test("voice organizer client preserves empty drafts and tolerates normalized aliases", () => {
  const empty = normalizeVoiceOrganizeResponse({
    tasks: [],
    questions: null,
    base_version: 7,
  }, "synthetic-project");
  assert.deepEqual(empty, { tasks: [], questions: [], base_version: 7 });

  const tolerant = normalizeVoiceOrganizeResponse({
    todos: {
      任务: {
        标题: "整理验收材料",
        下一步: "核对附件",
        计划日期: "明天",
      },
    },
    问题: [{ text: "是否需要签字？" }],
    base_version: 8,
  }, "synthetic-project");
  assert.deepEqual(tolerant, {
    tasks: [{
      title: "整理验收材料",
      next_action: "核对附件",
      project_id: "synthetic-project",
      planned_date: null,
      possible_duplicates: [],
    }],
    questions: ["是否需要签字？"],
    base_version: 8,
  });

  assert.throws(
    () => normalizeVoiceOrganizeResponse({
      tasks: [{ next_action: "没有标题的条目" }],
      questions: [],
      base_version: 9,
    }, "synthetic-project"),
    /没有可用标题/,
  );
});

test("press-and-hold starts on press, ends only for the matching pointer, and ignores short holds", () => {
  assert.equal(MIN_VOICE_RECORDING_MS, 800);
  const gesture = new PressAndHoldGesture();
  assert.equal(gesture.begin(17, 100), true);
  assert.equal(gesture.begin(18, 200), false);
  assert.equal(gesture.end(18, 500), "ignore");
  assert.equal(gesture.activePointerId, 17);
  assert.equal(gesture.end(17, 899), "too-short");
  assert.equal(gesture.activePointerId, null);

  assert.equal(gesture.begin(23, 1_000), true);
  assert.equal(gesture.end(23, 1_800), "stop");
});

test("cancelling a hold discards it and valid settings start recording without consent", () => {
  const gesture = new PressAndHoldGesture();
  assert.equal(gesture.begin(3, 0), true);
  assert.equal(gesture.cancel(4), false);
  assert.equal(gesture.cancel(3), true);
  assert.equal(gesture.activePointerId, null);

  assert.equal(voiceCaptureBlockReason({
    hasValidKey: false,
    mediaSupported: true,
  }), "key");
  assert.equal(voiceCaptureBlockReason({
    hasValidKey: true,
    mediaSupported: true,
  }), null);
  assert.equal(voiceCaptureBlockReason({
    hasValidKey: true,
    mediaSupported: false,
  }), "media");
  assert.equal(shouldSubmitVoiceRecording({ durationMs: 799, byteLength: 1_000, cancelled: false }), false);
  assert.equal(shouldSubmitVoiceRecording({ durationMs: 800, byteLength: 1_000, cancelled: true }), false);
  assert.equal(shouldSubmitVoiceRecording({ durationMs: 800, byteLength: 0, cancelled: false }), false);
  assert.equal(shouldSubmitVoiceRecording({ durationMs: 800, byteLength: 1_000, cancelled: false }), true);
});

test("voice drafts default to Shanghai today and keep an explicitly edited date", () => {
  const today = "2026-11-26";
  const draft = defaultVoiceDraftDate({
    title: "Synthetic draft",
    planned_date: null,
  }, today);
  assert.equal(draft.planned_date, today);
  assert.equal(draft.dateEdited, false);
  assert.equal(confirmedVoiceTaskDate(draft, today), today);
  assert.equal(voiceTaskDestination(draft, today), "today");

  const edited = { ...draft, planned_date: "2026-11-28", dateEdited: true };
  assert.equal(confirmedVoiceTaskDate(edited, today), "2026-11-28");
  assert.equal(voiceTaskDestination(edited, today), "planned");
  const cleared = { ...draft, planned_date: null, dateEdited: true };
  assert.equal(confirmedVoiceTaskDate(cleared, today), "");
  assert.equal(voiceTaskDestination(cleared, today), "undated-today");
});

test("a spoken date extracted by the organizer survives the default", () => {
  const today = "2026-11-26";
  const extracted = defaultVoiceDraftDate({ title: "Synthetic draft", planned_date: "2026-12-02" }, today);
  // "Today" must only be the fallback, never an override of the model's date.
  assert.equal(extracted.planned_date, "2026-12-02");
  assert.equal(confirmedVoiceTaskDate(extracted, today), "2026-12-02");
  assert.equal(voiceTaskDestination(extracted, today), "planned");
});

test("voice confirmation re-stamps the project the user currently selected", async () => {
  const voiceSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/voice-task-capture.tsx", import.meta.url),
    "utf8",
  );
  // The select stays editable after organizing, so confirming must use the current
  // selection rather than the project the organizer was told earlier.
  assert.match(voiceSource, /project_id: selectedProjectId \|\| task\.project_id/);
});

test("Today view keeps hold-to-speak and loads provider settings from the authenticated account", async () => {
  const voiceSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/voice-task-capture.tsx", import.meta.url),
    "utf8",
  );
  const ledgerSource = await readFile(
    new URL("../../spoken-project-ledger/src/app/ledger-client.tsx", import.meta.url),
    "utf8",
  );
  assert.match(ledgerSource, /<VoiceTaskCapture[\s\S]*?onConfirm=/);
  assert.match(ledgerSource, /showTextEntry && <div className="capture-text-entry">/);
  assert.match(voiceSource, /onPointerDown=\{handlePointerDown\}/);
  assert.match(voiceSource, /onPointerUp=\{handlePointerUp\}/);
  assert.match(voiceSource, /onPointerCancel=\{handlePointerCancel\}/);
  assert.match(voiceSource, /setPointerCapture\(event\.pointerId\)/);
  assert.match(voiceSource, /onLostPointerCapture=\{handleLostPointerCapture\}/);
  assert.match(voiceSource, /onContextMenu=\{\(event\) => event\.preventDefault\(\)\}/);
  assert.match(voiceSource, /voiceCaptureBlockReason\(\{/);
  assert.ok(voiceSource.indexOf("voiceCaptureBlockReason({") < voiceSource.indexOf("navigator.mediaDevices.getUserMedia"));
  assert.doesNotMatch(voiceSource, /voice-consent|发送与费用说明|承担费用/);
  assert.match(voiceSource, /手机：按住按钮说话，松开后转写并展示原文/);
  assert.match(voiceSource, /disabled=\{disabled \|\| settingsLoading \|\| !!settingsLoadError \|\| \(busy !== "" && !pressStarting\)\}/);
  assert.match(voiceSource, /planned_date: confirmedVoiceTaskDate\(task, confirmedToday\)/);
  assert.match(voiceSource, /planned_date: event\.target\.value \|\| null, dateEdited: true/);
  assert.match(voiceSource, /确认后加入今日任务/);
  assert.match(voiceSource, /loadAccountVoiceSettings/);
  assert.doesNotMatch(voiceSource, /X-Voice-API-Key|X-Voice-Transcription-Key/);
  assert.match(voiceSource, /isVoiceSettingsValid\(settings\)/);
  assert.match(voiceSource, /fetch\("\/api\/voice\/transcribe"/);
  assert.match(voiceSource, /convertRecordingToDeepSeekWav/);
  assert.match(voiceSource, /请先保存有效的整理密钥、所需转写密钥/);
  assert.match(voiceSource, /settings\.apiKeyConfigured/);
  assert.doesNotMatch(voiceSource, /process\.env|OPENAI_API_KEY\s*=/);
});
