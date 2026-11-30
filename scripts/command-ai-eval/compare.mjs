// Scores selection summaries per call and per stage, and compares groups of runs.
// node scripts/command-ai-eval/compare.mjs report <summary.json>...
// node scripts/command-ai-eval/compare.mjs compare <baseline.json>... -- <candidate.json>...
import { readFileSync } from 'node:fs';

export const UNKNOWN_CARDS = ['not_covered', 'cannot_diagnose'];
export const isUnknown = run => UNKNOWN_CARDS.includes(run.served);
export const isAnswered = run => run.served != null && !isUnknown(run);
const isRight = (item, run) => (item.class === 'answerable' ? item.cards.includes(run.served) : isUnknown(run));

/** The selection metrics as `scoreSelection` defines them: which runs count, and which are right. */
const METRICS = {
  accepted: {
    class: 'answerable',
    counts: item => item.runs.some(isAnswered),
    call: isAnswered,
    right: (item, run) => !isAnswered(run) || item.cards.includes(run.served)
  },
  answered: { class: 'answerable', right: (_, run) => isAnswered(run) },
  nearMiss: { class: 'near_miss', right: (_, run) => isUnknown(run) },
  outOfScope: { class: 'out_of_scope', right: (_, run) => isUnknown(run) }
};
const STAGES = ['router', 'selector', 'check'];
const HELP_CLASSES = ['answerable', 'near_miss', 'out_of_scope'];

export function wilson(right, total, z = 1.96) {
  if (total === 0) return [null, null];
  const p = right / total;
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  const centre = p + (z * z) / (2 * total);
  const scale = 1 + (z * z) / total;
  return [Math.max(0, (centre - spread) / scale), Math.min(1, (centre + spread) / scale)];
}

/** Exact two-sided McNemar p from the clusters that got worse (`b`) and better (`c`). */
export function mcnemar(b, c) {
  const n = b + c;
  let tail = 0;
  let term = 1;
  for (let i = 0; i <= Math.min(b, c); i++) {
    tail += term;
    term = (term * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/**
 * The stage that owns a wrong help reply, or null for a right one. The router owns a reply it did not hand to the
 * card selector (code rules included); the answer check owns a refused pick that named an accepted card; the
 * selector owns every other wrong pick, including one the check let through.
 */
export function missStage(item, run) {
  if (run.op === 'error') return 'error';
  if (isRight(item, run)) return null;
  if (run.op !== 'explain' || !run.selector) return 'router';
  return run.checked === 'refused' && run.picked?.some(id => item.cards.includes(id)) ? 'check' : 'selector';
}

// The check is right to pass an accepted pick and to refuse any other.
function checkRight(item, run) {
  const good =
    item.class === 'answerable' &&
    (run.checked === 'refused' ? run.picked?.some(id => item.cards.includes(id)) : item.cards.includes(run.served));
  return (run.checked === 'answers') === Boolean(good);
}

function stagesOf(items) {
  const runs = items.flatMap(item => item.runs.map(run => [item, run, missStage(item, run)]));
  const tally = list => ({ right: list.filter(([, , ok]) => ok).length, total: list.length });
  const live = runs.filter(([, run]) => run.op !== 'error');
  return {
    calls: runs.length,
    misses: Object.fromEntries(
      [...STAGES, 'error'].map(stage => [stage, runs.filter(([, , owner]) => owner === stage).length])
    ),
    router: tally(live.map(([item, run, owner]) => [item, run, owner !== 'router'])),
    selector: tally(
      live
        .filter(([, run]) => ['card', 'action'].includes(run.selector))
        .map(([item, run, owner]) => [item, run, owner !== 'selector' && run.op === 'explain'])
    ),
    check: tally(
      live
        .filter(([, run]) => ['answers', 'refused'].includes(run.checked))
        .map(([item, run]) => [item, run, checkRight(item, run)])
    )
  };
}

function metricOf(items, metric) {
  const members = items.filter(item => item.class === metric.class && (metric.counts?.(item) ?? true));
  if (members.length === 0) return undefined;
  const clusters = new Map();
  let right = 0;
  let total = 0;
  for (const item of members) {
    const runs = item.runs.filter(metric.call ?? (() => true));
    right += runs.filter(run => metric.right(item, run)).length;
    total += runs.length;
    clusters.set(item.cluster, (clusters.get(item.cluster) ?? true) && item.runs.every(run => metric.right(item, run)));
  }
  return {
    clusters: { pass: [...clusters.values()].filter(Boolean).length, total: clusters.size },
    calls: { right, total }
  };
}

/** Each set's metrics, per cluster (all calls of all members right, the gate's rule) and per call, and its misses by stage. */
export function selectionRates(results) {
  const sets = {};
  for (const set of [...new Set(results.map(item => item.set))]) {
    const items = results.filter(item => item.set === set);
    const entry = {};
    for (const [name, metric] of Object.entries(METRICS)) {
      const value = metricOf(items, metric);
      if (value) entry[name] = value;
    }
    entry.stages = {};
    for (const name of HELP_CLASSES) {
      const members = items.filter(item => item.class === name);
      if (members.length > 0) entry.stages[name] = stagesOf(members);
    }
    sets[set] = entry;
  }
  return sets;
}

const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const sd = values =>
  values.length < 2
    ? 0
    : Math.sqrt(values.reduce((sum, value) => sum + (value - mean(values)) ** 2, 0) / (values.length - 1));
const spread = (pairs, key) => {
  const values = pairs.map(pair => pair[key[0]] / pair[key[1]]);
  const sum = index => pairs.reduce((total, pair) => total + pair[key[index]], 0);
  return { values, mean: mean(values), sd: sd(values), ci: wilson(sum(0), sum(1)) };
};

/** Mean, sd and a pooled 95% Wilson interval of every metric over runs, and the misses of a run by stage. */
export function aggregate(summaries) {
  const rates = summaries.map(summary => selectionRates(summary.results));
  const report = { runs: summaries.length };
  for (const set of [...new Set(rates.flatMap(rate => Object.keys(rate)))]) {
    const present = rates.filter(rate => rate[set]).map(rate => rate[set]);
    report[set] = { stages: {} };
    for (const name of Object.keys(METRICS)) {
      const values = present.map(rate => rate[name]).filter(Boolean);
      if (values.length === 0) continue;
      report[set][name] = {
        runs: values.length,
        clusterCount: values[0].clusters.total,
        clusters: spread(
          values.map(value => value.clusters),
          ['pass', 'total']
        ),
        calls: spread(
          values.map(value => value.calls),
          ['right', 'total']
        )
      };
    }
    for (const name of HELP_CLASSES) {
      const stages = present.map(rate => rate.stages[name]).filter(Boolean);
      if (stages.length === 0) continue;
      const per = pick =>
        Object.fromEntries(Object.keys(pick(stages[0])).map(key => [key, mean(stages.map(s => pick(s)[key]))]));
      report[set].stages[name] = {
        calls: mean(stages.map(stage => stage.calls)),
        misses: per(stage => stage.misses),
        ...Object.fromEntries(
          STAGES.map(stage => {
            const right = stages.reduce((sum, value) => sum + value[stage].right, 0);
            const total = stages.reduce((sum, value) => sum + value[stage].total, 0);
            return [stage, total === 0 ? null : right / total];
          })
        )
      };
    }
  }
  return report;
}

// Per cluster over every call of every run on one side: right on most calls passes.
function clusterCalls(summaries, metric) {
  const clusters = new Map();
  for (const summary of summaries) {
    for (const item of summary.results) {
      if (item.class !== metric.class || !(metric.counts?.(item) ?? true)) continue;
      const tally = clusters.get(item.cluster) ?? { right: 0, total: 0 };
      for (const run of item.runs.filter(metric.call ?? (() => true))) {
        tally.total += 1;
        if (metric.right(item, run)) tally.right += 1;
      }
      clusters.set(item.cluster, tally);
    }
  }
  return clusters;
}

/** A paired comparison per set and metric: clusters that flip between the groups, McNemar on them, per-call rates. */
export function compareRuns(base, candidate) {
  const report = {};
  const sets = [...new Set([...base, ...candidate].flatMap(summary => summary.results.map(item => item.set)))];
  for (const set of sets) {
    report[set] = {};
    const only = summaries => summaries.map(summary => ({ results: summary.results.filter(item => item.set === set) }));
    for (const [name, metric] of Object.entries(METRICS)) {
      const before = clusterCalls(only(base), metric);
      const after = clusterCalls(only(candidate), metric);
      const paired = [...before.keys()].filter(key => after.has(key) && before.get(key).total && after.get(key).total);
      if (paired.length === 0) continue;
      const passes = tally => tally.right * 2 > tally.total;
      const better = paired.filter(key => !passes(before.get(key)) && passes(after.get(key)));
      const worse = paired.filter(key => passes(before.get(key)) && !passes(after.get(key)));
      const rate = clusters => {
        const list = paired.map(key => clusters.get(key));
        return list.reduce((sum, tally) => sum + tally.right, 0) / list.reduce((sum, tally) => sum + tally.total, 0);
      };
      report[set][name] = {
        pairs: paired.length,
        better,
        worse,
        p: mcnemar(worse.length, better.length),
        calls: { base: rate(before), candidate: rate(after) }
      };
    }
  }
  return report;
}

const fixed = value => (value === null || value === undefined ? '-' : value.toFixed(3));
const interval = ([low, high]) => `${fixed(low)}-${fixed(high)}`;

export function formatReport(report) {
  const lines = [
    `${report.runs} runs. Cluster score: every call of every member right (the release gate). Per call: what one user gets.`,
    '',
    '| set | metric | runs | cluster mean ± sd | cluster 95% CI | per-call mean ± sd | per-call 95% CI | clusters |',
    '|---|---|---|---|---|---|---|---|'
  ];
  for (const [set, entry] of Object.entries(report)) {
    if (set === 'runs') continue;
    for (const name of Object.keys(METRICS)) {
      const row = entry[name];
      if (!row) continue;
      lines.push(
        `| ${set} | ${name} | ${row.runs} | ${fixed(row.clusters.mean)} ± ${fixed(row.clusters.sd)} | ${interval(row.clusters.ci)} | ` +
          `${fixed(row.calls.mean)} ± ${fixed(row.calls.sd)} | ${interval(row.calls.ci)} | ${row.clusterCount} |`
      );
    }
  }
  lines.push(
    '',
    'Misses per run by owner stage, and each stage right on the calls it saw:',
    '',
    '| set | class | calls | router | selector | check | error | router right | selector right | check right |',
    '|---|---|---|---|---|---|---|---|---|---|'
  );
  for (const [set, entry] of Object.entries(report)) {
    if (set === 'runs') continue;
    for (const [name, row] of Object.entries(entry.stages)) {
      const misses = [...STAGES, 'error'].map(stage => row.misses[stage].toFixed(1)).join(' | ');
      lines.push(
        `| ${set} | ${name} | ${row.calls} | ${misses} | ${STAGES.map(stage => fixed(row[stage])).join(' | ')} |`
      );
    }
  }
  return lines.join('\n');
}

export function formatComparison(report) {
  const lines = [
    'Paired per cluster: a cluster passes a side when most of its calls there are right. p is exact McNemar on the flips.',
    '',
    '| set | metric | clusters | better | worse | net | p | per-call base | per-call candidate |',
    '|---|---|---|---|---|---|---|---|---|'
  ];
  const flips = [];
  for (const [set, entry] of Object.entries(report)) {
    for (const [name, row] of Object.entries(entry)) {
      lines.push(
        `| ${set} | ${name} | ${row.pairs} | ${row.better.length} | ${row.worse.length} | ` +
          `${row.better.length - row.worse.length} | ${row.p.toFixed(3)} | ${fixed(row.calls.base)} | ${fixed(row.calls.candidate)} |`
      );
      if (row.better.length + row.worse.length > 0) {
        flips.push(
          `- ${set} ${name}: better ${row.better.join(', ') || 'none'}; worse ${row.worse.join(', ') || 'none'}`
        );
      }
    }
  }
  return [...lines, '', ...flips].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, ...files] = process.argv.slice(2);
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  if (command === 'report' && files.length > 0) {
    console.log(formatReport(aggregate(files.map(read))));
  } else if (command === 'compare' && files.includes('--')) {
    const split = files.indexOf('--');
    console.log(formatComparison(compareRuns(files.slice(0, split).map(read), files.slice(split + 1).map(read))));
  } else {
    console.error('Usage: compare.mjs report <summary.json>... | compare <baseline.json>... -- <candidate.json>...');
    process.exit(2);
  }
}
