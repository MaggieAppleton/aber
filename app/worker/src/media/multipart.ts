// A streaming multipart/form-data reader. `request.formData()` holds the whole body in memory, which a 250 MB upload
// cannot do in a Worker, so this yields each part with its body as a stream of chunks.
export interface Part { name: string; filename?: string; type: string; body: AsyncGenerator<Uint8Array, void> }

const encoder = new TextEncoder();
const MAX_HEADER_BYTES = 16 * 1024;

function indexOf(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  const first = needle[0]!;
  for (let i = haystack.indexOf(first, from); i >= 0 && i + needle.length <= haystack.length; i = haystack.indexOf(first, i + 1)) {
    let k = 1; while (k < needle.length && haystack[i + k] === needle[k]) k++;
    if (k === needle.length) return i;
  }
  return -1;
}

export const boundaryOf = (contentType: string) => /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)?.[1] ?? /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)?.[2];

/** Each part's body must be read to its end (or left alone: the next part skips it) before asking for the next part. */
export async function* multipartParts(stream: ReadableStream<Uint8Array>, boundary: string): AsyncGenerator<Part, void> {
  const reader = stream.getReader();
  const open = encoder.encode(`--${boundary}`), separator = encoder.encode(`\r\n--${boundary}`), blank = encoder.encode('\r\n\r\n');
  let buffer: Uint8Array = new Uint8Array(0); let ended = false;
  const more = async () => {
    if (ended) return false;
    const next = await reader.read();
    if (next.done) { ended = true; return false; }
    if (buffer.length) { const joined = new Uint8Array(buffer.length + next.value.length); joined.set(buffer); joined.set(next.value, buffer.length); buffer = joined; } else buffer = next.value;
    return true;
  };
  try {
    for (let found = indexOf(buffer, open); found < 0; found = indexOf(buffer, open)) {
      buffer = buffer.subarray(Math.max(0, buffer.length - open.length));
      if (!(await more())) throw new Error('Invalid multipart body');
    }
    buffer = buffer.subarray(indexOf(buffer, open) + open.length);
    for (;;) {
      while (buffer.length < 2 && await more()) { /* wait for the two bytes after a boundary */ }
      if (buffer.length < 2 || (buffer[0] === 0x2d && buffer[1] === 0x2d)) return;
      let end = indexOf(buffer, blank);
      while (end < 0) {
        if (buffer.length > MAX_HEADER_BYTES || !(await more())) throw new Error('Invalid multipart body');
        end = indexOf(buffer, blank);
      }
      const headers = new TextDecoder().decode(buffer.subarray(0, end)); buffer = buffer.subarray(end + blank.length);
      const disposition = /^content-disposition:(.*)$/im.exec(headers)?.[1] ?? '';
      const name = /\bname="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1] ?? '';
      const filename = /\bfilename="((?:[^"\\]|\\.)*)"/i.exec(disposition)?.[1];
      const type = /^content-type:\s*(.*?)\s*$/im.exec(headers)?.[1] ?? '';
      let finished = false;
      const body = (async function* () {
        for (;;) {
          const at = indexOf(buffer, separator);
          if (at >= 0) { const chunk = buffer.subarray(0, at); buffer = buffer.subarray(at + separator.length); finished = true; if (chunk.length) yield chunk; return; }
          // Hold back enough bytes that a boundary split across two reads is still found.
          if (buffer.length > separator.length) { const chunk = buffer.subarray(0, buffer.length - separator.length); buffer = buffer.subarray(chunk.length); yield chunk; }
          if (!(await more())) throw new Error('Invalid multipart body');
        }
      })();
      yield { name, filename: filename === undefined ? undefined : filename.replace(/\\(.)/g, '$1'), type, body };
      if (!finished) for await (const _ of body) { /* skip the part's remaining bytes */ }
    }
  } finally { reader.cancel().catch(() => {}); }
}
