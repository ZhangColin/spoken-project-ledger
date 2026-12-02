// Reads a provider HTTP body while enforcing a byte ceiling.
//
// The previous code did `await response.text()` and only then compared the length:
// a misconfigured or hostile endpoint could stream hundreds of megabytes into the
// API process before the cap was applied. This reads incrementally and aborts as
// soon as the ceiling is crossed. A declared Content-Length lets us reject early
// without reading anything at all.
export async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("response too large");
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("response too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    // Release the underlying stream on every path, including the size abort.
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8");
}
