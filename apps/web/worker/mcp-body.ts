const MAX_REQUEST_BYTES = 16 * 1024;

export async function boundedBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("Content-Length")) > MAX_REQUEST_BYTES) {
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
      if (done) return JSON.parse(text + decoder.decode());
      count += value.length;
      if (count > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        throw new RangeError("Request is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
