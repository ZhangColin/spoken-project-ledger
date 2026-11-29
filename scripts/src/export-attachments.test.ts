import assert from "node:assert/strict";
import { test } from "node:test";
import { parseObjectStoragePath, resolveExportFilePath } from "./export-attachments.js";

test("parses Replit bucket paths with and without a leading slash", () => {
  assert.deepEqual(parseObjectStoragePath("/bucket-example/.private"), {
    bucket: "bucket-example",
    prefix: ".private",
  });
  assert.deepEqual(parseObjectStoragePath("bucket-example/public/assets/"), {
    bucket: "bucket-example",
    prefix: "public/assets",
  });
});

test("parses standard gs:// bucket URLs", () => {
  assert.deepEqual(parseObjectStoragePath("gs://bucket-example/private/uploads"), {
    bucket: "bucket-example",
    prefix: "private/uploads",
  });
});

test("rejects empty or invalid bucket paths", () => {
  assert.throws(() => parseObjectStoragePath("  "), /不能为空/);
  assert.throws(() => parseObjectStoragePath("/"), /识别 bucket/);
  assert.throws(() => parseObjectStoragePath("gs:///missing-bucket"), /无效|识别 bucket/);
});

test("keeps downloaded object paths within the chosen export group", () => {
  assert.equal(
    resolveExportFilePath("/tmp/attachments/files", "public:0", "images/photo.jpg"),
    "/tmp/attachments/files/public_0/images/photo.jpg",
  );
  assert.throws(
    () => resolveExportFilePath("/tmp/attachments/files", "private", "../outside.txt"),
    /超出导出目录范围/,
  );
});
