import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { normalizeProviderBaseUrl } from "./voice-task-service";

function isNonPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split(".").map(Number);
    const [a, b, c] = octets;
    return a === 0 || a === 10 || a === 127 || a! >= 224 ||
      (a === 100 && b! >= 64 && b! <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && (b === 0 && (c === 0 || c === 2) || b === 88 && c === 99 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    return !normalized.startsWith("2") && !normalized.startsWith("3") ||
      normalized.startsWith("2001:db8:") ||
      normalized.startsWith("::ffff:") ||
      normalized.startsWith("fe80:") ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("ff");
  }
  return true;
}

export async function isSafeProviderBaseUrl(value: string): Promise<boolean> {
  let normalized: string;
  try {
    normalized = normalizeProviderBaseUrl(value);
  } catch {
    return false;
  }
  const hostname = new URL(normalized).hostname.toLowerCase();
  if (
    isIP(hostname) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".test") ||
    hostname.endsWith(".example")
  ) return false;
  try {
    const addresses = await new Promise<Awaited<ReturnType<typeof lookup>>[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("dns timeout")), 5000);
      lookup(hostname, { all: true, verbatim: true })
        .then((results) => resolve(results))
        .catch(reject)
        .finally(() => clearTimeout(timer));
    });
    return addresses.length > 0 && addresses.every(({ address }) => !isNonPublicAddress(address));
  } catch {
    return false;
  }
}
