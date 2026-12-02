// node --test scripts/  (sem rede externa: um servidor HTTP local faz o papel dos serviços)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { apply, probe, run } from './check.mjs';

let server;
let base;
let failing = false;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/ok') return res.end('{"issuer":"x"}');
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/login' });
      return res.end();
    }
    if (req.url === '/flaky') {
      res.writeHead(failing ? 503 : 200);
      return res.end('');
    }
    res.writeHead(500);
    res.end('erro');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('probe: status esperado, redirecionamento sem seguir, conteúdo e erro', async () => {
  assert.equal((await probe({ url: `${base}/ok`, expect: [200], contains: '"issuer"' })).ok, true);
  assert.equal((await probe({ url: `${base}/redirect`, expect: [200, 307] })).ok, true);
  const wrong = await probe({ url: `${base}/ok`, expect: [200], contains: 'outra coisa' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /conteúdo esperado/);
  const down = await probe({ url: `${base}/boom`, expect: [200] });
  assert.deepEqual([down.ok, down.status, down.error], [false, 500, 'HTTP 500']);
  const refused = await probe({ url: 'http://127.0.0.1:9/', expect: [200] });
  assert.deepEqual([refused.ok, refused.status, refused.error], [false, 0, 'sem conexão']);
});

test('apply: resumo do dia, transições e janela de 90 dias', () => {
  const service = { id: 's', name: 'S', description: 'd' };
  const t0 = new Date('2026-12-02T10:00:00Z');
  let { next, event } = apply(undefined, service, { ok: true, status: 200, ms: 40, error: null }, t0);
  assert.equal(event, null);
  assert.deepEqual(next.days, [{ d: '2026-12-02', n: 1, f: 0, ms: 40 }]);

  ({ next, event } = apply(next, service, { ok: false, status: 0, ms: 15000, error: 'sem conexão' }, new Date('2026-12-02T10:05:00Z')));
  assert.equal(event.type, 'down');
  assert.equal(next.since, '2026-12-02T10:05:00.000Z');
  assert.deepEqual(next.days, [{ d: '2026-12-02', n: 2, f: 1, ms: 40 }]);

  ({ next, event } = apply(next, service, { ok: true, status: 200, ms: 50, error: null }, new Date('2026-12-02T11:20:00Z')));
  assert.deepEqual(event, { type: 'up', downFor: '1 h 15 min' });

  const old = { ...next, days: Array.from({ length: 95 }, (_, i) => ({ d: `x${i}`, n: 1, f: 0, ms: 1 })) };
  ({ next } = apply(old, service, { ok: true, status: 200, ms: 1, error: null }, new Date('2026-12-03T00:00:00Z')));
  assert.equal(next.days.length, 90);
  assert.equal(next.days.at(-1).d, '2026-12-03');
});

test('run: grava o estado, detecta a queda e a volta (sem token do GitHub, sem issue)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'status-'));
  const servicesPath = join(dir, 'services.json');
  const dataPath = join(dir, 'data', 'status.json');
  await writeFile(
    servicesPath,
    JSON.stringify([
      { id: 'ok', name: 'Ok', description: 'ok', url: `${base}/ok`, expect: [200], contains: '"issuer"' },
      { id: 'flaky', name: 'Instável', description: 'flaky', url: `${base}/flaky`, expect: [200] },
    ]),
  );
  delete process.env.GITHUB_TOKEN;
  delete process.env.DISCORD_WEBHOOK_URL;

  failing = false;
  let out = await run({ servicesPath, dataPath, retryMs: 10, now: new Date('2026-12-02T10:00:00Z') });
  assert.deepEqual(out.services.map((s) => s.up), [true, true]);

  failing = true;
  out = await run({ servicesPath, dataPath, retryMs: 10, now: new Date('2026-12-02T10:05:00Z') });
  assert.deepEqual(out.services.map((s) => s.up), [true, false]);
  assert.equal(out.services[1].error, 'HTTP 503');

  failing = false;
  out = await run({ servicesPath, dataPath, retryMs: 10, now: new Date('2026-12-02T10:10:00Z') });
  assert.equal(out.services[1].up, true);
  assert.deepEqual(out.services[1].days, [{ d: '2026-12-02', n: 3, f: 1, ms: out.services[1].days[0].ms }]);

  const saved = JSON.parse(await readFile(dataPath, 'utf8'));
  assert.equal(saved.updatedAt, '2026-12-02T10:10:00.000Z');
  assert.equal(saved.services.length, 2);
});
