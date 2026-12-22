import { PROMPTS } from '../src/generated/prompts.js';
export function promptFor(name: 'process-dump' | 'link-evidence' | 'tripwire' | 'chat'): { system: string; promptVersion: string } {
  const [version, ...body] = PROMPTS[name]!.split('\n');
  return { system: body.join('\n').trim(), promptVersion: version!.replace(/^Version:\s*/, '').trim() };
}
