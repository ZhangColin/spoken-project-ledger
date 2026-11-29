import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const { classifySelectedImage } = await import(
  "../../spoken-project-ledger/src/app/image-file-utils.ts"
);
const componentUrl = new URL(
  "../../spoken-project-ledger/src/app/image-intake.tsx",
  import.meta.url,
);
const stylesUrl = new URL(
  "../../spoken-project-ledger/src/app/image-intake.css",
  import.meta.url,
);

const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

test("the visible label is directly associated with the file input, with no scripted input click", async () => {
  const [component, styles] = await Promise.all([
    readFile(componentUrl, "utf8"),
    readFile(stylesUrl, "utf8"),
  ]);
  assert.match(component, /const fileInputId = useId\(\)/);
  assert.match(component, /<input id=\{fileInputId\} className="intake-file-input"[^>]*disabled=\{locked\} \/>/);
  assert.match(component, /<label htmlFor=\{fileInputId\} className=\{`intake-button intake-file-picker/);
  assert.doesNotMatch(component, /fileInput\.current\?\.click\(\)/);
  assert.match(styles, /\.intake-file-input\{pointer-events:auto;/);
  assert.match(styles, /\.intake-file-picker\{cursor:pointer\}/);
  assert.match(styles, /\.intake-file-input:focus-visible\+\.intake-file-picker/);
});

test("the nonstandard image/jpg MIME is canonicalized to JPEG", async () => {
  const file = new File([jpegBytes], "receipt.jpg", { type: "image/jpg" });
  assert.deepEqual(await classifySelectedImage(file), {
    mimeType: "image/jpeg",
    convertHeic: false,
  });
});

test("a JPEG with an empty browser MIME is accepted from its image extension and signature", async () => {
  const file = new File([jpegBytes], "receipt.jpeg", { type: "" });
  assert.deepEqual(await classifySelectedImage(file), {
    mimeType: "image/jpeg",
    convertHeic: false,
  });
});

test("a recognized HEIC/HEIF container is marked for local JPEG conversion", async () => {
  const heicBytes = new Uint8Array(24);
  heicBytes.set(new TextEncoder().encode("ftypheic"), 4);
  heicBytes.set(new TextEncoder().encode("mif1"), 16);
  const file = new File([heicBytes], "photo.heic", { type: "" });
  assert.deepEqual(await classifySelectedImage(file), {
    mimeType: "image/heic",
    convertHeic: true,
  });
});

test("unsupported file contents produce a clear export-to-JPEG-or-PNG message", async () => {
  const file = new File(["not an image"], "notes.txt", { type: "text/plain" });
  await assert.rejects(
    () => classifySelectedImage(file),
    /无法识别此图片格式.*导出为 JPEG 或 PNG/,
  );
});
