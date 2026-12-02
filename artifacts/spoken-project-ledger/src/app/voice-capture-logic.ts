export const MIN_VOICE_RECORDING_MS = 800;

export type HoldEndResult = "stop" | "too-short" | "ignore";

export class PressAndHoldGesture {
  private pointerId: number | null = null;
  private startedAt = 0;

  begin(pointerId: number, startedAt: number): boolean {
    if (this.pointerId !== null) return false;
    this.pointerId = pointerId;
    this.startedAt = startedAt;
    return true;
  }

  end(pointerId: number, endedAt: number): HoldEndResult {
    if (this.pointerId !== pointerId) return "ignore";
    const duration = Math.max(0, endedAt - this.startedAt);
    this.pointerId = null;
    this.startedAt = 0;
    return duration >= MIN_VOICE_RECORDING_MS ? "stop" : "too-short";
  }

  cancel(pointerId?: number): boolean {
    if (this.pointerId === null) return false;
    if (pointerId !== undefined && this.pointerId !== pointerId) return false;
    this.pointerId = null;
    this.startedAt = 0;
    return true;
  }

  get activePointerId(): number | null {
    return this.pointerId;
  }
}

export function voiceCaptureBlockReason(input: {
  hasValidKey: boolean;
  mediaSupported: boolean;
}): "key" | "media" | null {
  if (!input.hasValidKey) return "key";
  if (!input.mediaSupported) return "media";
  return null;
}

export function shouldSubmitVoiceRecording(input: {
  durationMs: number;
  byteLength: number;
  cancelled: boolean;
}): boolean {
  return !input.cancelled &&
    input.durationMs >= MIN_VOICE_RECORDING_MS &&
    input.byteLength > 0;
}

export type VoiceDateDraft = {
  planned_date: string | null;
  dateEdited: boolean;
};

export type VoiceOrganizeDraftTask = {
  title: string;
  next_action: string;
  project_id: string;
  planned_date: string | null;
  possible_duplicates: string[];
};

const ORGANIZE_TASK_KEYS = ["tasks", "todos", "items", "task_list", "todo_list", "待办", "待办事项", "任务", "事项", "任务列表", "待办列表"];
const ORGANIZE_QUESTION_KEYS = ["questions", "question", "clarifications", "unresolved_questions", "issues", "问题", "疑问", "待确认", "待澄清"];
const ORGANIZE_TITLE_KEYS = ["title", "task_title", "taskTitle", "name", "标题", "任务标题", "事项标题", "任务名称", "事项名称", "任务", "事项"];
const ORGANIZE_NEXT_KEYS = ["next_action", "nextAction", "next_step", "nextStep", "下一步", "下一步行动", "后续行动"];
const ORGANIZE_DATE_KEYS = ["planned_date", "plannedDate", "plan_date", "planDate", "计划日期", "日期"];
const ORGANIZE_QUESTION_TEXT_KEYS = ["question", "text", "content", "prompt", "clarification", "问题", "疑问", "内容"];

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstOrganizeValue(record: Record<string, unknown>, keys: string[]): { found: boolean; value: unknown } {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (record[key] !== undefined && record[key] !== null) return { found: true, value: record[key] };
  }
  return {
    found: keys.some((key) => Object.prototype.hasOwnProperty.call(record, key)),
    value: undefined,
  };
}

function organizeText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

function aliasedOrganizeText(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const text = organizeText(record[key]);
    if (text !== null) return text;
  }
  return null;
}

function organizeTaskRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") return { title: value };
  const outer = objectRecord(value);
  if (!outer) return null;
  for (const key of ["task", "item", "任务", "事项", "任务详情", "fields"]) {
    const nested = objectRecord(outer[key]);
    if (nested) return { ...outer, ...nested };
  }
  return outer;
}

function validOrganizeDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
}

function normalizeOrganizeTask(value: unknown, projectId: string): VoiceOrganizeDraftTask {
  const task = organizeTaskRecord(value);
  if (!task) {
    throw new Error("整理结果包含无法显示的任务；转写原文仍可单独保存。");
  }
  const title = aliasedOrganizeText(task, ORGANIZE_TITLE_KEYS);
  if (!title) {
    throw new Error("整理结果包含没有可用标题的任务；转写原文仍可单独保存。");
  }
  const rawDate = ORGANIZE_DATE_KEYS
    .map((key) => task[key])
    .find((date) => date !== undefined && date !== null && !(typeof date === "string" && !date.trim()));
  const duplicates = task.possible_duplicates ?? task.possibleDuplicates;
  return {
    title,
    next_action: aliasedOrganizeText(task, ORGANIZE_NEXT_KEYS) ?? title,
    project_id: typeof task.project_id === "string" && task.project_id.trim()
      ? task.project_id
      : typeof task.projectId === "string" && task.projectId.trim()
        ? task.projectId
        : projectId,
    planned_date: validOrganizeDate(typeof rawDate === "string" ? rawDate.trim() : rawDate),
    possible_duplicates: Array.isArray(duplicates)
      ? duplicates.filter((duplicate): duplicate is string => typeof duplicate === "string")
      : [],
  };
}

function normalizeOrganizeQuestion(value: unknown): string | null {
  if (typeof value === "string") return value.trim();
  const record = objectRecord(value);
  return record ? aliasedOrganizeText(record, ORGANIZE_QUESTION_TEXT_KEYS) : null;
}

export function normalizeVoiceOrganizeResponse(
  value: unknown,
  fallbackProjectId: string,
): { tasks: VoiceOrganizeDraftTask[]; questions: string[]; base_version: number } {
  const response = objectRecord(value);
  if (!response) {
    throw new Error("整理服务没有返回可显示的草稿；转写原文仍可单独保存。");
  }
  const taskCollection = firstOrganizeValue(response, ORGANIZE_TASK_KEYS);
  const questionCollection = firstOrganizeValue(response, ORGANIZE_QUESTION_KEYS);
  if (!taskCollection.found && !questionCollection.found) {
    throw new Error("整理服务没有返回任务或问题字段；转写原文仍可单独保存。");
  }
  const rawTaskValue = taskCollection.value;
  const rawTasks = rawTaskValue === undefined || rawTaskValue === null
    ? []
    : Array.isArray(rawTaskValue)
      ? rawTaskValue
      : typeof rawTaskValue === "object"
        ? [rawTaskValue]
        : null;
  if (!rawTasks) {
    throw new Error("整理结果中的任务字段无法显示；转写原文仍可单独保存。");
  }
  if (rawTasks.length > 10) {
    throw new Error("整理结果包含过多任务，无法显示；转写原文仍可单独保存。");
  }
  const rawQuestionValue = questionCollection.value;
  const rawQuestions = rawQuestionValue === undefined || rawQuestionValue === null
    ? []
    : Array.isArray(rawQuestionValue)
      ? rawQuestionValue
      : [rawQuestionValue];
  if (rawQuestions.length > 20) {
    throw new Error("整理结果包含过多问题，无法显示；转写原文仍可单独保存。");
  }
  const tasks = rawTasks.map((task) => normalizeOrganizeTask(task, fallbackProjectId));
  const questions = rawQuestions.map(normalizeOrganizeQuestion);
  if (questions.some((question) => question === null || question.length > 500)) {
    throw new Error("整理结果包含无法显示的问题；转写原文仍可单独保存。");
  }
  if (!Number.isInteger(response.base_version) || (response.base_version as number) < 0) {
    throw new Error("整理结果缺少有效的账本版本；转写原文仍可单独保存。");
  }
  return {
    tasks,
    questions: (questions as string[]).filter((question) => question.length > 0),
    base_version: response.base_version as number,
  };
}

export function defaultVoiceDraftDate<T extends { planned_date: string | null }>(
  task: T,
  today: string | null,
): T & VoiceDateDraft {
  return {
    ...task,
    // The organizer's extracted date wins; "today" is only the fallback, so a
    // spoken date ("下周三") is not silently replaced by the current day.
    planned_date: task.planned_date ?? today,
    dateEdited: false,
  };
}

export function confirmedVoiceTaskDate(task: VoiceDateDraft, today: string | null): string {
  if (task.dateEdited) return task.planned_date ?? "";
  return task.planned_date ?? today ?? "";
}

export function voiceTaskDestination(
  task: VoiceDateDraft,
  today: string | null,
): "today" | "planned" | "undated-today" {
  const date = task.dateEdited ? task.planned_date : task.planned_date ?? today;
  if (!date) return "undated-today";
  return date === today ? "today" : "planned";
}
