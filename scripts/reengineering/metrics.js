'use strict';

// Structure metrics for the API layer: size, route count, fan-out, dependency
// cycles. Prints JSON. With --check it fails when api.js grows past the limits
// agreed after the backups extraction, so CI keeps the monolith from growing back.
//
//   node scripts/reengineering/metrics.js [--check]

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src');
const API = 'src/web/routes/api.js';
const BACKUPS = 'src/web/routes/backups.js';
const LIMITS = { lines: 3050, routes: 110, cycleSize: 18 };

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const listJs = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return listJs(full);
    return e.name.endsWith('.js') ? [full] : [];
  });

function resolveLocal(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  return [base, `${base}.js`, path.join(base, 'index.js')].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
}

/** file -> Set of local modules it requires, lazy requires included. */
function buildGraph() {
  const graph = new Map();
  for (const file of listJs(SRC)) {
    const deps = new Set();
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
      const target = resolveLocal(file, m[1]);
      if (target && target !== file) deps.add(rel(target));
    }
    graph.set(rel(file), deps);
  }
  return graph;
}

function reachable(graph, start) {
  const seen = new Set();
  const queue = [start];
  while (queue.length) {
    for (const next of graph.get(queue.pop()) || []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/** Groups of modules that all depend on each other, largest first. */
function cycles(graph) {
  const reach = new Map([...graph.keys()].map((f) => [f, reachable(graph, f)]));
  const done = new Set();
  const groups = [];
  for (const [file, seen] of reach) {
    if (done.has(file) || !seen.has(file)) continue;
    const group = [...seen].filter((f) => reach.get(f)?.has(file));
    group.forEach((f) => done.add(f));
    groups.push(group.sort());
  }
  return groups.sort((a, b) => b.length - a.length);
}

function describe(graph, file) {
  if (!fs.existsSync(path.join(ROOT, file))) return null;
  const source = read(file);
  return {
    lines: source.split('\n').length - 1,
    routes: [...source.matchAll(/^\s*router\.(get|post|put|patch|delete)\(/gm)].length,
    fanOut: graph.get(file).size,
  };
}

const graph = buildGraph();
const groups = cycles(graph);
const result = {
  modules: graph.size,
  api: describe(graph, API),
  backups: describe(graph, BACKUPS),
  cycles: { groups: groups.length, largest: groups[0]?.length || 0 },
};
console.log(JSON.stringify(result, null, 2));

if (process.argv.includes('--check')) {
  const problems = [];
  if (result.api.lines > LIMITS.lines) problems.push(`api.js has ${result.api.lines} lines, limit ${LIMITS.lines}`);
  if (result.api.routes > LIMITS.routes)
    problems.push(`api.js has ${result.api.routes} routes, limit ${LIMITS.routes}`);
  if (result.cycles.largest > LIMITS.cycleSize)
    problems.push(`the largest dependency cycle has ${result.cycles.largest} modules, limit ${LIMITS.cycleSize}`);
  if (problems.length) {
    console.error(`Structure check failed:\n- ${problems.join('\n- ')}`);
    process.exitCode = 1;
  }
}
