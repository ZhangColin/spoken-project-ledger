import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges, AppError, preview } from "../src/lib/ledger-domain/model.ts";

const instant = "2026-06-10T08:00:00.000Z";

function project(id, name) {
  return {
    id,
    name,
    goal: "",
    status: "active",
    completion_rule: "Synthetic completion",
    external_links: [],
    version: 1,
    created_at: instant,
  };
}

function task(overrides = {}) {
  return {
    id: "task-1",
    project_id: "project-a",
    title: "Synthetic task",
    status: "todo",
    next_action: "Synthetic next action",
    dependencies: [],
    version: 1,
    updated_at: instant,
    created_at: instant,
    completed_at: null,
    verification_state: "user_reported",
    source_ref: "synthetic",
    ...overrides,
  };
}

function ledger(tasks = [], projects = [project("project-a", "项目A")]) {
  return {
    projects,
    tasks,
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

function rejection(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

test("a same-title create is rejected instead of being dropped silently", () => {
  const data = ledger([task({ id: "existing", title: "整理验收材料" })]);
  const error = rejection(() =>
    applyChanges(
      data,
      [{ type: "create", values: { title: "整理验收材料", project_id: "project-a" } }],
      instant,
      instant,
    ),
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.status, 409);
  assert.equal(error.code, "DUPLICATE_TASK");
  assert.equal(error.details.candidate.id, "existing");
});

test("a confirmed duplicate is created when allow_duplicate is sent", () => {
  const data = ledger([task({ id: "existing", title: "写周报" })]);
  const applied = applyChanges(
    data,
    [{ type: "create", values: { title: "写周报", project_id: "project-a", allow_duplicate: true } }],
    instant,
    instant,
  );
  assert.equal(applied.effective.length, 1);
  assert.equal(applied.data.tasks.length, 2);
  assert.equal(applied.data.tasks[1].title, "写周报");
});

test("the same title in a different project is still allowed", () => {
  const data = ledger(
    [task({ id: "existing", title: "写周报", project_id: "project-a" })],
    [project("project-a", "项目A"), project("project-b", "项目B")],
  );
  const applied = applyChanges(
    data,
    [{ type: "create", values: { title: "写周报", project_id: "project-b" } }],
    instant,
    instant,
  );
  assert.equal(applied.data.tasks.length, 2);
  assert.equal(applied.data.tasks[1].project_id, "project-b");
});

test("a cancelled prerequisite releases its dependent", () => {
  const data = ledger([
    task({ id: "pre", title: "前置", status: "cancelled" }),
    task({ id: "dep", title: "后继", status: "blocked", dependencies: ["pre"] }),
  ]);
  const applied = applyChanges(
    data,
    [{ type: "update", id: "dep", values: { status: "doing" } }],
    instant,
    instant,
  );
  const dependent = applied.data.tasks.find((item) => item.id === "dep");
  assert.equal(dependent.status, "doing");
});

test("an unfinished prerequisite still blocks its dependent", () => {
  const data = ledger([
    task({ id: "pre", title: "前置", status: "todo" }),
    task({ id: "dep", title: "后继", status: "todo", dependencies: ["pre"] }),
  ]);
  const error = rejection(() =>
    applyChanges(data, [{ type: "update", id: "dep", values: { status: "doing" } }], instant, instant),
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, "BLOCKED");
});

test("preview scopes duplicate detection to the target project", () => {
  const data = ledger(
    [task({ id: "existing", title: "写周报", project_id: "project-b" })],
    [project("p-inbox", "收件箱"), project("project-b", "项目B")],
  );
  const result = preview("新增写周报", data, 1, "synthetic-source", instant);
  assert.equal(result.questions.length, 0);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].type, "create");
  assert.equal(result.changes[0].values.project_id, "p-inbox");
});

test("preview still reports a duplicate inside the target project", () => {
  const data = ledger(
    [task({ id: "existing", title: "写周报", project_id: "p-inbox" })],
    [project("p-inbox", "收件箱")],
  );
  const result = preview("新增写周报", data, 1, "synthetic-source", instant);
  assert.equal(result.changes.length, 0);
  assert.match(result.summary, /已有相同任务/);
});

test("a deep dependency chain validates without overflowing the stack", () => {
  const tasks = [];
  for (let i = 0; i < 2000; i += 1) {
    tasks.push(task({ id: `t${i}`, title: `T${i}`, dependencies: i === 0 ? [] : [`t${i - 1}`] }));
  }
  const applied = applyChanges(
    ledger(tasks),
    [{ type: "update", id: "t0", values: { next_action: "下一步" } }],
    instant,
    instant,
  );
  assert.equal(applied.data.tasks.length, 2000);
});

test("a wide diamond dependency graph validates in linear time", () => {
  // 24 layers of two mutually cross-linked nodes: the old per-task walk expanded
  // this into 2^24 paths, the single colour-marked DFS stays linear.
  const tasks = [task({ id: "a0", title: "A0" }), task({ id: "b0", title: "B0" })];
  for (let layer = 1; layer < 24; layer += 1) {
    const previous = [`a${layer - 1}`, `b${layer - 1}`];
    tasks.push(task({ id: `a${layer}`, title: `A${layer}`, dependencies: previous }));
    tasks.push(task({ id: `b${layer}`, title: `B${layer}`, dependencies: previous }));
  }
  const applied = applyChanges(
    ledger(tasks),
    [{ type: "update", id: "a0", values: { next_action: "下一步" } }],
    instant,
    instant,
  );
  assert.equal(applied.data.tasks.length, 48);
});

test("a dependency cycle is still rejected", () => {
  const data = ledger([
    task({ id: "a", title: "A", dependencies: ["b"] }),
    task({ id: "b", title: "B", dependencies: ["a"] }),
  ]);
  const error = rejection(() =>
    applyChanges(data, [{ type: "update", id: "a", values: { next_action: "x" } }], instant, instant),
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, "CYCLE");
});

test("a repeated library reference is rejected instead of silently dropped", () => {
  const documentChange = {
    type: "document",
    values: { library_ref: "libfile_abc123", project_id: "project-a", filename: "初稿.docx" },
  };
  const first = applyChanges(ledger(), [documentChange], instant, instant);
  assert.equal(first.data.documents.length, 1);
  assert.equal(first.effective.length, 1);

  const error = rejection(() =>
    applyChanges(first.data, [{ type: "document", id: first.data.documents[0].id, values: documentChange.values }], instant, instant),
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.status, 409);
  assert.equal(error.code, "DUPLICATE_VERSION");
});

test("next_action length limit is the same on create and update", () => {
  const longText = "说".repeat(1500);
  const created = applyChanges(
    ledger(),
    [{ type: "create", id: "long-task", values: { title: "长下一步", project_id: "project-a", next_action: longText } }],
    instant,
    instant,
  );
  assert.equal(created.data.tasks[0].next_action.length, 1500);

  const updated = applyChanges(
    created.data,
    [{ type: "update", id: "long-task", values: { next_action: `${longText}再补` } }],
    instant,
    instant,
  );
  assert.equal(updated.data.tasks[0].next_action.length, 1502);
});
