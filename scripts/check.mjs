// Verificação externa dos serviços públicos da Arkandia (ADR-0014 no arkandiacore). Roda no GitHub Actions a cada
// 5 min, FORA da VPS monitorada. Sem dependências: Node 24 (fetch nativo).
//
// - Cada serviço de services.json é testado com uma nova tentativa depois de 10 s (evita alarme por um pacote perdido).
// - data/status.json guarda o estado atual e o resumo diário dos últimos 90 dias; é o que a página lê.
// - Quando um serviço cai, abre um issue "incidente" (o GitHub avisa por e-mail quem acompanha o repositório) e, se
//   houver o segredo DISCORD_WEBHOOK_URL, avisa no Discord. Quando volta, comenta a duração e fecha o issue.
//
// Este repositório é público: aqui só entram endereços públicos e o histórico de disponibilidade.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAYS_KEPT = 90;
const TIMEOUT_MS = 15_000;
const USER_AGENT = 'arkandia-status (+https://github.com/arkandiagames/status)';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Uma requisição: sem seguir redirecionamento (um 307 para o login já prova que o app respondeu). */
export async function probe(service) {
  const started = performance.now();
  try {
    const res = await fetch(service.url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': USER_AGENT },
    });
    const ms = Math.round(performance.now() - started);
    const statusOk = service.expect.includes(res.status);
    if (statusOk && service.contains) {
      const body = await res.text();
      if (!body.includes(service.contains)) return { ok: false, status: res.status, ms, error: 'resposta sem o conteúdo esperado' };
      return { ok: true, status: res.status, ms, error: null };
    }
    await res.body?.cancel();
    return statusOk ? { ok: true, status: res.status, ms, error: null } : { ok: false, status: res.status, ms, error: `HTTP ${res.status}` };
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    return { ok: false, status: 0, ms, error: err?.name === 'TimeoutError' ? `sem resposta em ${TIMEOUT_MS / 1000} s` : 'sem conexão' };
  }
}

export async function check(service, retryMs) {
  const first = await probe(service);
  if (first.ok) return first;
  await sleep(retryMs);
  return probe(service);
}

function duration(fromIso, to) {
  const minutes = Math.max(1, Math.round((to - new Date(fromIso)) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

/** Aplica um resultado ao estado: resumo do dia, transição (caiu/voltou) e o que avisar. */
export function apply(previous, service, result, now) {
  const day = now.toISOString().slice(0, 10);
  const days = [...(previous?.days ?? [])];
  let today = days.at(-1);
  if (!today || today.d !== day) {
    today = { d: day, n: 0, f: 0, ms: 0 };
    days.push(today);
  } else {
    today = { ...today };
    days[days.length - 1] = today;
  }
  today.n += 1;
  if (result.ok) today.ms += result.ms;
  else today.f += 1;

  const wasUp = previous ? previous.up : true;
  const changed = wasUp !== result.ok;
  const next = {
    id: service.id,
    name: service.name,
    description: service.description,
    up: result.ok,
    since: changed || !previous ? now.toISOString() : previous.since,
    lastCheck: now.toISOString(),
    status: result.status,
    ms: result.ms,
    error: result.error,
    issue: previous?.issue ?? null,
    days: days.slice(-DAYS_KEPT),
  };
  const event = !changed ? null : result.ok ? { type: 'up', downFor: duration(previous.since, now) } : { type: 'down' };
  return { next, event };
}

// ------------------------------------------------------------------ avisos (GitHub e Discord)

async function github(method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': USER_AGENT,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok && res.status !== 404) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

async function ensureLabel() {
  const label = await github('GET', '/labels/incidente');
  if (label?.name) return;
  await github('POST', '/labels', { name: 'incidente', color: 'e5000a', description: 'Serviço fora do ar (aberto e fechado pela verificação)' });
}

async function discord(text) {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return;
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => console.error('aviso no Discord falhou'));
}

async function notify(entry, event, now) {
  const when = now.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  if (event.type === 'down') {
    const text = `🔴 ${entry.name} fora do ar desde ${when} (${entry.error}).`;
    console.log(text);
    if (process.env.GITHUB_TOKEN) {
      await ensureLabel();
      const issue = await github('POST', '/issues', {
        title: `${entry.name} fora do ar`,
        body: `A verificação externa não alcançou **${entry.name}** desde ${when}.\n\n- Endereço verificado: ${entry.description}\n- Resultado: ${entry.error}\n\nEste issue fecha sozinho quando o serviço voltar.`,
        labels: ['incidente'],
      });
      entry.issue = issue?.number ?? null;
    }
    await discord(text);
  } else {
    const text = `🟢 ${entry.name} voltou em ${when}, depois de ${event.downFor}.`;
    console.log(text);
    if (process.env.GITHUB_TOKEN && entry.issue) {
      await github('POST', `/issues/${entry.issue}/comments`, { body: `Voltou em ${when}, depois de ${event.downFor} fora do ar.` });
      await github('PATCH', `/issues/${entry.issue}`, { state: 'closed', state_reason: 'completed' });
    }
    entry.issue = null;
    await discord(text);
  }
}

// ------------------------------------------------------------------ execução

export async function run({ servicesPath = 'services.json', dataPath = 'data/status.json', retryMs = 10_000, now = new Date() } = {}) {
  const services = JSON.parse(await readFile(servicesPath, 'utf8'));
  const data = await readJson(dataPath, { updatedAt: null, services: [] });
  const previousById = new Map(data.services.map((s) => [s.id, s]));
  const results = await Promise.all(services.map((s) => check(s, retryMs)));

  const next = [];
  for (const [i, service] of services.entries()) {
    const { next: entry, event } = apply(previousById.get(service.id), service, results[i], now);
    if (event) {
      try {
        await notify(entry, event, now);
      } catch (err) {
        console.error(`aviso de ${service.id} falhou: ${err.message}`);
      }
    }
    next.push(entry);
    console.log(`${entry.up ? 'ok   ' : 'FORA '} ${service.id.padEnd(12)} ${String(entry.status).padStart(3)} ${entry.ms} ms${entry.error ? ` (${entry.error})` : ''}`);
  }

  const out = { updatedAt: now.toISOString(), services: next };
  await mkdir(dirname(dataPath), { recursive: true });
  await writeFile(dataPath, `${JSON.stringify(out, null, 1)}\n`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run();
}
