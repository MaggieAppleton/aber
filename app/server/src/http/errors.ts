import type { Context } from 'hono';
import { z } from 'zod';

/** Maps tool and validation failures to the HTTP errors both the Node server and the Worker return. */
export function handleError(error: Error, c: Context) {
  if (error instanceof z.ZodError) return c.json({ error: error.issues.map(issue => issue.message).join('; ') }, 400);
  if (error instanceof SyntaxError) return c.json({ error: 'Invalid JSON' }, 400);
  if (error.name === 'AuthorityError') return c.json({ error: error.message }, 403);
  if (/not found|does not exist|unknown tool/i.test(error.message)) return c.json({ error: error.message }, 404);
  if (/invalid|needs |required|cannot|must |already|missing|constraint|no such|expired|refus|tombstone/i.test(error.message)) return c.json({ error: error.message }, 400);
  console.error('Request failed:', error.name, error.message);
  return c.json({ error: 'Something went wrong. Try again.' }, 500);
}
