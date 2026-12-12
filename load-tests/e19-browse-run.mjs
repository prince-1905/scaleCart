// E19b runner: one k6 browse run (e19-browse.js) plus what it cost the ORIGIN (the API container).
//
//   node load-tests/e19-browse-run.mjs <label> <base url> <visitors/s> [duration=60s] [--cold-edge]
//
// Origin cost = API CPU (cgroup cpu.stat, average cores over the run), photo resizes and HTTP requests the API served
// (its /metrics before and after). Appends one JSON line to load-tests/results/e19b-browse.jsonl.
// Run with RATE_LIMIT_ENABLED=false on the API: every k6 request comes from one IP.
import { execFileSync, execSync } from 'node:child_process';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [label, base, rate, duration = '60s', ...flags] = process.argv.slice(2);
const ROOT = resolve(import.meta.dirname, '..');
const K6 = process.env.K6 ?? 'C:/Program Files/k6/k6.exe';
const summaryFile = resolve(ROOT, `load-tests/results/e19b-${label}-summary.json`);

const dc = (args) => execSync(`docker compose ${args}`, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const cpuUsec = () => Number(/usage_usec (\d+)/.exec(dc('exec -T api cat /sys/fs/cgroup/cpu.stat'))[1]);
function apiMetrics() {
  const text = dc(`exec -T api node -e "fetch('http://127.0.0.1:3000/metrics').then(r=>r.text()).then(t=>process.stdout.write(t))"`);
  const resizes = Number(/media_resizes_total\{result="ok"\} (\d+)/.exec(text)?.[1] ?? 0);
  const busy = Number(/media_resizes_total\{result="busy"\} (\d+)/.exec(text)?.[1] ?? 0);
  const requests = [...text.matchAll(/^http_server_request_duration_seconds_count\{[^}]*\} (\d+)/gm)].reduce((s, m) => s + Number(m[1]), 0);
  return { resizes, busy, requests };
}

if (flags.includes('--cold-edge')) {
  dc('restart cdn-edge');
  await sleep(1500);
}
const before = { ...apiMetrics(), cpu: cpuUsec(), at: Date.now() };
const started = new Date().toISOString();
rmSync(summaryFile, { force: true });
try {
  execFileSync(K6, ['run', '--quiet', '--summary-export', summaryFile, '-e', `BASE=${base}`, '-e', `RATE=${rate}`, '-e', `DURATION=${duration}`, resolve(ROOT, 'load-tests/e19-browse.js')], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
} catch (err) {
  // k6 exits non-zero when a threshold fails; the summary is still written. Anything else (k6 missing) is fatal.
  if (err.code === 'ENOENT' || !(err.status > 0)) throw err;
}
const after = { ...apiMetrics(), cpu: cpuUsec(), at: Date.now() };
// The API's largest memory use during the run (Prometheus).
async function maxMemoryMb() {
  try {
    const q = encodeURIComponent(`max_over_time(process_resident_memory_bytes{job="api"}[${Math.ceil((after.at - before.at) / 1000)}s])`);
    const j = await (await fetch(`http://localhost:9090/api/v1/query?query=${q}`)).json();
    return Math.round(Math.max(...j.data.result.map((r) => Number(r.value[1]))) / 1048576);
  } catch {
    return null;
  }
}
const k = JSON.parse(readFileSync(summaryFile, 'utf8')).metrics;
const secs = (after.at - before.at) / 1000;
const ms = (name, stat) => Math.round(k[name]?.[stat] ?? NaN);
const cache = Object.fromEntries(
  Object.entries(k)
    .filter(([n]) => n.startsWith('edge_status{cache:'))
    .map(([n, v]) => [n.slice('edge_status{cache:'.length, -1), v.count])
    .filter(([, c]) => c > 0),
);
const served = Object.values(cache).reduce((a, b) => a + b, 0);
const result = {
  label,
  base,
  rate: Number(rate),
  duration,
  started,
  visitorRequests: k.http_reqs.count,
  reqPerSec: Math.round(k.http_reqs.rate),
  failedPct: +(100 * (k.failed_requests?.value ?? 0)).toFixed(2),
  droppedIterations: k.dropped_iterations?.count ?? 0,
  hitPct: served ? +(100 * (cache.HIT ?? 0) / served).toFixed(1) : null,
  cache,
  p50: { list: ms('http_req_duration{type:list}', 'p(50)'), photo: ms('http_req_duration{type:photo}', 'p(50)'), product: ms('http_req_duration{type:product}', 'p(50)'), bigphoto: ms('http_req_duration{type:bigphoto}', 'p(50)') },
  p95: { list: ms('http_req_duration{type:list}', 'p(95)'), photo: ms('http_req_duration{type:photo}', 'p(95)'), product: ms('http_req_duration{type:product}', 'p(95)'), bigphoto: ms('http_req_duration{type:bigphoto}', 'p(95)') },
  origin: {
    requests: after.requests - before.requests,
    resizes: after.resizes - before.resizes,
    cpuCores: +((after.cpu - before.cpu) / 1e6 / secs).toFixed(2),
    maxMemoryMb: await maxMemoryMb(),
    busy503: after.busy - before.busy,
  },
};
appendFileSync(resolve(ROOT, 'load-tests/results/e19b-browse.jsonl'), JSON.stringify(result) + '\n');
console.log(JSON.stringify(result));
