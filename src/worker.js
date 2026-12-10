// Cloudflare Worker entry point.
import { handleRequest } from './app.js';
import { runWeeklyEmail } from './mail.js';
import schema1 from '../migrations/0001_init.sql';
import schema2 from '../migrations/0002_link_emails.sql';
import schema3 from '../migrations/0003_ai_connections.sql';
import { embeddedAssets } from './static.js';

// The schema is idempotent (CREATE … IF NOT EXISTS), so a fresh database sets itself up
// on first use. `wrangler d1 migrations apply` does the same thing explicitly.
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      const probe = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_connections'").first();
      if (probe) return;
      const statements = `${schema1}\n${schema2}\n${schema3}`
        .replace(/--[^\n]*/g, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/') || path.startsWith('/feed/') || path === '/mcp' || path.startsWith('/oauth/')) {
      try {
        await ensureSchema(env);
      } catch (err) {
        console.error('schema setup failed', err);
        return new Response(JSON.stringify({ error: 'skcedule is starting up. Please try again in a moment.' }), {
          status: 503,
          headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5' },
        });
      }
    }
    // The web app's files are packed into the Worker; use them unless an assets binding is configured.
    return handleRequest(request, env.ASSETS ? env : { ...env, ASSETS: embeddedAssets }, ctx);
  },

  // Weekly email delivery. Does nothing until a sender is configured (see README).
  async scheduled(controller, env, ctx) {
    const origin = env.PUBLIC_ORIGIN;
    if (!origin) return;
    await ensureSchema(env);
    const summary = await runWeeklyEmail(env, Date.now(), origin.replace(/\/$/, ''));
    console.log('weekly email run', JSON.stringify(summary));
  },
};
