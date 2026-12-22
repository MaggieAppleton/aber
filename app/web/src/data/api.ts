import { PUBLIC } from "./public";
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function request<T = any>(path: string, options?: RequestInit): Promise<T> {
  if (PUBLIC && options?.method && options.method !== "GET") throw new ApiError("This copy is read-only", 405);
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(body.error?.message ?? body.error ?? body.message ?? `Request failed (${response.status})`, response.status);
  return body;
}

export const callTool = <T = any>(name: string, input: Record<string, unknown>) => request<T>(`/api/tools/${name}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
});

// Files go up in pieces (a Worker cannot take a 250 MB body in one request); the Node server has no /api/uploads
// and takes the same files as one multipart form, which is also what happens when a browser cannot do pieces.
let stagedUploads: boolean | undefined;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function sendPiece(id: string, n: number, bytes: Blob) {
  for (let attempt = 0; ; attempt++) {
    try { return await request(`/api/uploads/${id}/parts/${n}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes }); }
    catch (error) {
      // A rejected piece (4xx) will not improve by retrying; dropped connections and 5xx will.
      if (attempt >= 3 || (error instanceof ApiError && error.status >= 400 && error.status < 500)) throw error;
      await sleep(500 * 2 ** attempt);
    }
  }
}

/** Uploads a file in pieces and returns its upload id, or undefined when the server takes whole forms instead. */
async function stage(file: File): Promise<string | undefined> {
  if (stagedUploads === false) return undefined;
  let started: { id: string; pieceBytes: number; pieces: number };
  try { started = await request("/api/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: file.name, type: file.type, size: file.size }) }); }
  catch (error) {
    if (error instanceof ApiError && [404, 405, 501].includes(error.status)) { stagedUploads = false; return undefined; }
    throw error;
  }
  stagedUploads = true;
  try {
    for (let n = 1; n <= started.pieces; n++) await sendPiece(started.id, n, file.slice((n - 1) * started.pieceBytes, n * started.pieceBytes));
    await request(`/api/uploads/${started.id}/complete`, { method: "POST" });
  } catch (error) {
    fetch(`/api/uploads/${started.id}`, { method: "DELETE" }).catch(() => {});
    throw error;
  }
  return started.id;
}

export async function capture(input: { text?: string; urls?: string[]; context?: unknown[]; files?: File[]; capturedFrom?: string }) {
  const files = (input.files ?? []).filter(file => file.size > 0);
  const base = { text: input.text, urls: input.urls, context: input.context, from: input.capturedFrom ?? "column" };
  if (files.length) {
    const uploads: string[] = [];
    for (const file of files) { const id = await stage(file); if (!id) break; uploads.push(id); }
    if (uploads.length === files.length) return request("/api/dumps", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...base, uploads }) });
    const form = new FormData();
    form.set("text", input.text ?? "");
    form.set("from", input.capturedFrom ?? "column");
    form.set("context", JSON.stringify(input.context ?? []));
    form.set("urls", JSON.stringify(input.urls ?? []));
    files.forEach(file => form.append("files", file));
    return request("/api/dumps", { method: "POST", body: form });
  }
  return request("/api/dumps", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(base) });
}

export async function uploadMedia(file: File) {
  const upload = await stage(file);
  if (upload) return request("/api/media", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ upload }) });
  const form = new FormData(); form.set("file", file);
  return request("/api/media", { method: "POST", body: form });
}
