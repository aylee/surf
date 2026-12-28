export function imageDataUrl(blob: Blob): Promise<string> {
  // Image CSP allows data URLs and same-origin files.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("No image"));
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error("Image read cancelled"));
    reader.readAsDataURL(blob);
  });
}
