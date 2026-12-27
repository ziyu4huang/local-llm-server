#!/usr/bin/env node
// fake-llama-server.mjs — a stand-in for llama-server used by the tests and by anyone who wants
// to run the daemon without a model. Accepts the argv the daemon builds (--port, -m, -a, --version,
// and ignores the rest), answers /health, /v1/models, /v1/chat/completions (JSON and SSE stream)
// and /props, and echoes which alias/port served the request so tests can assert routing.
//
//   FAKE_START_DELAY_MS  time before /health answers (default 300; simulates a cold start)
//   FAKE_BUILD           build number reported by --version (default 99999)
import http from 'node:http';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  // FAKE_VERSION_STDERR=1 mimics the real llama-server, which prints the version line on stderr
  (process.env.FAKE_VERSION_STDERR ? console.error : console.log)(`version: 1.2.0 (build ${process.env.FAKE_BUILD ?? '99999'}, commit deadbeef)`);
  process.exit(0);
}
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const port = Number(arg('--port') || 8080);
const alias = arg('-a') || 'model';
const model = arg('-m') || 'unknown';
const delay = Number(process.env.FAKE_START_DELAY_MS ?? 300);

setTimeout(() => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/health') return json(200, { status: 'ok' });
      if (req.url === '/v1/models') return json(200, { object: 'list', data: [{ id: alias, object: 'model', owned_by: 'fake' }] });
      if (req.url === '/props') return json(200, { default_generation_settings: { n_ctx: 4096 }, stub: true });
      if (req.url.startsWith('/v1/chat/completions') || req.url.startsWith('/v1/completions') || req.url.startsWith('/v1/embeddings')) {
        let j = {}; try { j = JSON.parse(body); } catch { /* keep going with an empty request */ }
        console.log(`prompt eval time = 10 ms / 32 tokens ( 0.31 ms per token, 3200.00 tokens per second)`);
        console.log(`eval time = 1000 ms / 50 runs ( 20.00 ms per token, 50.00 tokens per second)`);
        console.log(`n_tokens = 77`);
        if (j.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          let i = 0;
          const timer = setInterval(() => {
            i += 1;
            res.write(`data: {"id":"stub","choices":[{"delta":{"content":"chunk${i} "}}]}\n\n`);
            if (i === 3) { res.write('data: [DONE]\n\n'); res.end(); clearInterval(timer); }
          }, Number(j.slow_ms ?? 60));
          res.on('close', () => clearInterval(timer));   // not req: in Node >= 16 the server-side req emits 'close' as soon as its body is consumed
          return;
        }
        return json(200, { stub: true, alias, port, model, requestedModel: j.model ?? null, argv: args,
          choices: [{ index: 0, message: { role: 'assistant', content: `hello from ${alias} on port ${port}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          timings: { predicted_per_second: 50, prompt_per_second: 3200, predicted_n: 5, prompt_n: 32, prompt_ms: 10 } });
      }
      json(404, { error: 'not found', stub: true });
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`fake llama-server "${alias}" (${model}) listening on ${port}`));
}, delay);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
