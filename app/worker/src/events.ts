// Fans tool events out to open SSE streams. Nothing polls: a stream wakes only on a committed tool event or its heartbeat.
const HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();
const frame = (data: object) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);

export class EventHub {
  private streams = new Set<(chunk: Uint8Array) => void>();
  get size() { return this.streams.size; }
  publish() { for (const send of this.streams) send(frame({ type: 'changed' })); }
  stream(): Response {
    let send!: (chunk: Uint8Array) => void;
    let beat: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        send = chunk => { try { controller.enqueue(chunk); } catch { this.streams.delete(send); } };
        this.streams.add(send);
        send(frame({ type: 'changed' }));
        beat = setInterval(() => send(frame({ type: 'heartbeat' })), HEARTBEAT_MS);
      },
      cancel: () => { this.streams.delete(send); clearInterval(beat); },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' } });
  }
}
