// Worker version of server/src/agents/transcribe.ts. The Node one shells out to ffprobe and ffmpeg; this sends files
// up to 24 MB whole and cuts longer ones in JavaScript at quiet points (src/media/split-audio.ts), without re-encoding.
import { transcribe } from 'ai';
import { MockTranscriptionModelV4 } from 'ai/test';
import { transcriptionModel } from '../../server/src/agents/models.js';
import { recordedAdapter } from '../../server/src/agents/adapters.js';
import type { AgentDatabase, RunContext } from '../../server/src/agents/types.js';
import { splitAudio, UnsupportedAudioError } from '../src/media/split-audio.js';
import { media, keyOf, rangeReader } from '../src/media/bucket.js';

export const MAX_TRANSCRIBE_BYTES = 24_000_000;
const PER_MINUTE_USD = 0.0045;

export async function transcribeFile(db: AgentDatabase, path: string, ctx: RunContext = {}, fakeText = 'Synthetic voice fixture: Small models keep getting cheaper.'): Promise<string> {
  return recordedAdapter(db, 'transcribe', 'gpt-transcribe', ctx, async report => {
    ctx.signal?.throwIfAborted();
    if (process.env.AGENT_MODE === 'fake') {
      const result = await transcribe({
        model: new MockTranscriptionModelV4({ doGenerate: async () => ({ text: fakeText, segments: [], language: 'en', durationInSeconds: 60, warnings: [], response: { timestamp: new Date(), modelId: 'gpt-transcribe' } }) }),
        audio: new Uint8Array([0]), maxRetries: 0,
      });
      return { value: result.text, trace: [{ type: 'transcribe', synthetic: true }] };
    }
    const key = keyOf(path);
    const head = await media().head(key);
    if (!head) throw new Error('Media file not found');
    if (head.size <= MAX_TRANSCRIBE_BYTES) {
      const bytes = new Uint8Array(await (await media().get(key))!.arrayBuffer());
      const result = await transcribe({ model: transcriptionModel, audio: bytes, maxRetries: 0, abortSignal: ctx.signal });
      // If the provider reports no length, assume a slow 48 kbit/s file, which over- rather than under-counts the cost.
      const seconds = result.durationInSeconds ?? Math.max(1, bytes.length / 6000);
      return { value: result.text, costUsd: seconds / 60 * PER_MINUTE_USD, trace: [{ type: 'transcribe', seconds, chunks: 1 }] };
    }
    const texts: string[] = []; let seconds = 0;
    try {
      for await (const piece of splitAudio(rangeReader(key), head.size)) {
        ctx.signal?.throwIfAborted();
        const result = await transcribe({ model: transcriptionModel, audio: piece.bytes, maxRetries: 0, abortSignal: ctx.signal });
        texts.push(result.text); seconds += result.durationInSeconds ?? piece.seconds;
        report({ costUsd: seconds / 60 * PER_MINUTE_USD, trace: [{ type: 'transcribe', seconds, completedChunks: texts.length }] });
      }
    } catch (error) {
      if (error instanceof UnsupportedAudioError) throw new Error(`Could not prepare audio: ${error.message}`);
      throw error;
    }
    return { value: texts.join('\n\n'), costUsd: seconds / 60 * PER_MINUTE_USD, trace: [{ type: 'transcribe', seconds, chunks: texts.length }] };
  });
}
