import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  createPasswordHash,
  verifyPassword,
} from "../src/lib/app-auth-service.ts";
import {
  readHiddenInput,
  runHashSetup,
  validatePastedHash,
} from "../scripts/create-login-password-hash.mjs";

class MemoryOutput {
  text = "";

  write(value) {
    this.text += String(value);
    return true;
  }
}

class FakeTTY extends EventEmitter {
  isTTY;
  rawModeChanges = [];
  resumeCount = 0;
  respond;

  constructor(respond, { isTTY = true } = {}) {
    super();
    this.respond = respond;
    this.isTTY = isTTY;
  }

  setRawMode(enabled) {
    this.rawModeChanges.push(enabled);
  }

  resume() {
    const chunks = this.respond(this.resumeCount++);
    queueMicrotask(() => {
      for (const chunk of chunks) this.emit("data", chunk);
    });
  }

  pause() {}
}

function bytesOneAtATime(text) {
  return [...Buffer.from(text, "utf8")].map((byte) => Buffer.from([byte]));
}

function countOf(text, search) {
  return text.split(search).length - 1;
}

test("generated synthetic hashes self-check through the production verifier", () => {
  const password = "  合成 Unicode 密码  ";
  const hash = createPasswordHash(password, Buffer.alloc(16, 81));

  assert.equal(verifyPassword(password, hash), true);
  assert.equal(verifyPassword(password.trim(), hash), false);
  assert.deepEqual(validatePastedHash(password, hash), {
    format_valid: true,
    password_match: true,
  });
});

test("exact pasted text is validated and malformed wrappers are rejected without trimming", () => {
  const password = "Synthetic-only-password-2026";
  const hash = createPasswordHash(password, Buffer.alloc(16, 82));

  assert.deepEqual(validatePastedHash(password, hash), {
    format_valid: true,
    password_match: true,
  });
  assert.deepEqual(validatePastedHash("different synthetic password", hash), {
    format_valid: true,
    password_match: false,
  });

  const invalidInputs = [
    ` ${hash}`,
    `${hash} `,
    `\n${hash}`,
    `${hash}\r\n`,
    `${hash}\r\n${hash}`,
    `"${hash}"`,
    hash.slice(0, -1),
  ];
  for (const pastedText of invalidInputs) {
    assert.deepEqual(
      validatePastedHash(password, pastedText),
      { format_valid: false, password_match: false },
      "invalid pasted text must not be normalized",
    );
  }
});

test("hidden input preserves Unicode, edge spaces, and pasted line breaks across byte chunks", async () => {
  const password = "  合成🗣️密码  ";
  const input = new FakeTTY((resume) =>
    resume === 0
      ? [...bytesOneAtATime(password), Buffer.from("\r")]
      : [],
  );
  const output = new MemoryOutput();

  const value = await readHiddenInput({
    input,
    output,
    mode: "password",
    prompt: "hidden prompt: ",
  });

  assert.equal(value, password);
  assert.equal(output.text, "hidden prompt: ");
  assert.deepEqual(input.rawModeChanges, [true, false]);
});

test("Ctrl+D submits exact multiline paste; bracketed-paste framing spans chunks", async () => {
  const pasted = `line one\r\nline two "quoted"`;
  const input = new FakeTTY(() => [
    ...bytesOneAtATime(`\u001b[200~${pasted}\u001b[201~`),
    Buffer.from("\u0004"),
  ]);
  const output = new MemoryOutput();

  const value = await readHiddenInput({
    input,
    output,
    mode: "paste",
    prompt: "paste prompt: ",
  });

  assert.equal(value, pasted);
  assert.equal(output.text, "paste prompt: ");
  assert.deepEqual(input.rawModeChanges, [true, false]);
});

test("private workflow generates once, verifies exact paste, and never echoes hidden input", async () => {
  const password = "  合成 workflow 密码  ";
  const output = new MemoryOutput();
  const input = new FakeTTY((resume) => {
    if (resume === 0) return [...bytesOneAtATime(password), Buffer.from("\r")];

    const hashLine = output.text
      .split("\n")
      .find((line) => line.startsWith("scrypt$"));
    assert.ok(hashLine);
    return [
      ...bytesOneAtATime(`\u001b[200~${hashLine}\u001b[201~`),
      Buffer.from("\u0004"),
    ];
  });

  assert.equal(await runHashSetup({ input, output }), true);
  const hashLine = output.text.split("\n").find((line) => line.startsWith("scrypt$"));
  assert.ok(hashLine);
  assert.equal(countOf(output.text, hashLine), 1);
  assert.equal(output.text.includes(password), false);
  assert.match(
    output.text.slice(output.text.indexOf("Paste the exact text")),
    /^Paste the exact text[^\n]*\ngenerated_self_check=true\nformat_valid=true\npassword_match=true\n$/,
  );
  assert.deepEqual(input.rawModeChanges, [true, false, true, false]);
});

test("non-TTY input and cancellation fail safely without echoing input", async () => {
  const output = new MemoryOutput();
  const nonTTY = new FakeTTY(() => [], { isTTY: false });
  await assert.rejects(
    readHiddenInput({
      input: nonTTY,
      output,
      mode: "password",
      prompt: "must not print",
    }),
    /TTY_REQUIRED/,
  );
  assert.equal(output.text, "");

  const cancelledText = "synthetic-cancelled-input";
  const cancelledTTY = new FakeTTY(() => [Buffer.from(`${cancelledText}\u0003`)]);
  await assert.rejects(
    runHashSetup({ input: cancelledTTY, output }),
    /CANCELLED/,
  );
  assert.equal(output.text.includes(cancelledText), false);
  assert.deepEqual(cancelledTTY.rawModeChanges, [true, false]);
});

test("cancelling pasted verification does not echo the pasted candidate", async () => {
  const password = "synthetic-cancel-check-password";
  const pastedCandidate = "synthetic-pasted-not-a-real-hash";
  const output = new MemoryOutput();
  const input = new FakeTTY((resume) =>
    resume === 0
      ? [...bytesOneAtATime(password), Buffer.from("\r")]
      : [Buffer.from(`${pastedCandidate}\u0003`)],
  );

  await assert.rejects(runHashSetup({ input, output }), /CANCELLED/);
  assert.equal(output.text.includes(password), false);
  assert.equal(output.text.includes(pastedCandidate), false);
  assert.equal(output.text.includes("format_valid="), false);
  assert.deepEqual(input.rawModeChanges, [true, false, true, false]);
});
