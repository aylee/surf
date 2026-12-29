export async function boundedBody(request: Request, maxBytes = 16 * 1024): Promise<unknown> {
  return JSON.parse(await boundedText(request, maxBytes));
}

export async function boundedText(request: Request | Response, maxBytes: number): Promise<string> {
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    void request.body?.cancel().catch(() => {});
    throw new RangeError("Request is too large.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("Missing request body.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let count = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      count += value.length;
      if (count > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new RangeError("Request is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
