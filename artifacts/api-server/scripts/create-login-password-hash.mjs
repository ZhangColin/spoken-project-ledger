import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import {
  AuthConfigurationError,
  createPasswordHash,
  verifyPassword,
} from "../src/lib/app-auth-service.ts";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

function createPasteControlFilter() {
  const controls = [PASTE_START, PASTE_END];
  let pending = "";

  return {
    push(character) {
      pending += character;
      let output = "";
      while (pending) {
        if (controls.includes(pending)) {
          pending = "";
          break;
        }
        if (controls.some((control) => control.startsWith(pending))) break;
        output += pending[0];
        pending = pending.slice(1);
      }
      return output;
    },
    flush() {
      const output = pending;
      pending = "";
      return output;
    },
  };
}

export function readHiddenInput({ input, output, prompt, mode }) {
  if (
    !input?.isTTY ||
    typeof input.setRawMode !== "function" ||
    typeof input.on !== "function"
  ) {
    return Promise.reject(new Error("TTY_REQUIRED"));
  }

  output.write(prompt);
  const decoder = new StringDecoder("utf8");
  const pasteFilter = createPasteControlFilter();
  const characters = [];

  return new Promise((resolve, reject) => {
    let settled = false;

    const appendFiltered = (text) => {
      for (const character of text) {
        if (mode === "password" && (character === "\u007f" || character === "\b")) {
          characters.pop();
        } else if (
          mode === "paste" ||
          character >= " " ||
          character === "\t"
        ) {
          characters.push(character);
        }
      }
    };

    const cleanup = () => {
      input.off("data", onData);
      input.off("error", onError);
      input.off("end", onEnd);
      try {
        input.setRawMode(false);
      } catch {
        // Best-effort terminal restoration. Never include input in errors.
      }
      input.pause();
    };

    const finish = (result, cancelled = false) => {
      if (settled) return;
      settled = true;

      const trailing = decoder.end();
      if (trailing) appendFiltered(pasteFilter.push(trailing));
      appendFiltered(pasteFilter.flush());

      const value = characters.join("");
      characters.fill("");
      characters.length = 0;
      cleanup();

      if (cancelled) reject(new Error("CANCELLED"));
      else resolve(result ?? value);
    };

    const onError = () => finish(undefined, true);
    const onEnd = () => finish(undefined, true);
    const onData = (chunk) => {
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), "utf8");
      const text = decoder.write(bytes);
      for (const character of text) {
        if (character === "\u0003") {
          finish(undefined, true);
          return;
        }
        if (mode === "password" && (character === "\r" || character === "\n")) {
          finish(undefined);
          return;
        }
        if (mode === "password" && character === "\u0004") {
          finish(undefined, true);
          return;
        }
        if (mode === "paste" && character === "\u0004") {
          appendFiltered(pasteFilter.flush());
          finish(undefined);
          return;
        }
        appendFiltered(pasteFilter.push(character));
      }
    };

    input.on("data", onData);
    input.on("error", onError);
    input.on("end", onEnd);
    try {
      input.setRawMode(true);
      input.resume();
    } catch {
      finish(undefined, true);
    }
  });
}

export function validatePastedHash(password, pastedText) {
  try {
    return {
      format_valid: true,
      password_match: verifyPassword(password, pastedText),
    };
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return { format_valid: false, password_match: false };
    }
    // The parser runs before scrypt in verifyPassword. A later verifier failure
    // means the format parsed, but a match was not established.
    return { format_valid: true, password_match: false };
  }
}

export async function runHashSetup({ input = process.stdin, output = process.stdout } = {}) {
  let password = "";
  let generatedHash = "";
  let pastedText = "";
  try {
    password = await readHiddenInput({
      input,
      output,
      mode: "password",
      prompt: "Enter the existing password (hidden; press Enter when done): ",
    });

    generatedHash = createPasswordHash(password);
    let generatedSelfCheck = false;
    try {
      generatedSelfCheck = verifyPassword(password, generatedHash) === true;
    } catch {
      generatedSelfCheck = false;
    }
    if (!generatedSelfCheck) {
      output.write("\ngenerated_self_check=false\nformat_valid=false\npassword_match=false\n");
      return false;
    }

    output.write(
      "\nGenerated hash — copy only the single line below:\n",
    );
    output.write(`${generatedHash}\n`);
    pastedText = await readHiddenInput({
      input,
      output,
      mode: "paste",
      prompt:
        "Paste the exact text intended for the Secret (hidden; Enter is included; press Ctrl+D to finish): ",
    });

    const result = validatePastedHash(password, pastedText);
    output.write(
      `\ngenerated_self_check=true\nformat_valid=${result.format_valid}\npassword_match=${result.password_match}\n`,
    );
    return result.format_valid && result.password_match;
  } finally {
    password = "";
    generatedHash = "";
    pastedText = "";
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runHashSetup().catch(() => {
    process.stdout.write(
      "\nCancelled or unavailable terminal input. No settings were changed.\n",
    );
    process.exitCode = 1;
  });
}
