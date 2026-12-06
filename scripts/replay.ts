import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { uid } from '../packages/core/src/state.js';
import {
  evalScenarioSchema,
  evaluateRun,
  summarizeEvaluation,
  type ScenarioEvaluation,
} from '../packages/core/src/eval.js';
import type { Run } from '../packages/contracts/src/index.js';

const flags = process.argv.slice(2),
  file =
    flags.find((x) => !x.startsWith('--')) ??
    'tests/fixtures/conversation-scenarios.jsonl';
const cases = (await readFile(file, 'utf8'))
  .trim()
  .split('\n')
  .map((line) => evalScenarioSchema.parse(JSON.parse(line)));

if (!flags.includes('--run')) {
  const byCategory: Record<string, number> = {};
  for (const c of cases)
    byCategory[c.category] = (byCategory[c.category] ?? 0) + 1;
  process.stdout.write(
    JSON.stringify(
      {
        cases: cases.length,
        byCategory,
        mode: 'validate_only',
        note: 'Use --run with a configured local daemon for billable model calls. Results remain shadow.',
      },
      null,
      2,
    ) + '\n',
  );
} else {
  const base = process.env.MIMIC_API_URL ?? 'http://127.0.0.1:3212',
    token =
      process.env.MIMIC_INTERNAL_TOKEN ??
      (
        await readFile(
          resolve(process.env.MIMIC_DATA_DIR ?? 'data', 'control.token'),
          'utf8',
        )
      ).trim();
  const headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
  };
  const c = await fetch(base + '/api/config', { headers });
  if (!c.ok) throw new Error('daemon_unavailable');
  const config = (await c.json()).config;
  if (config.mode !== 'shadow') throw new Error('replay_requires_shadow_mode');
  const results: {
    id: string;
    category: string;
    expected: unknown;
    evaluation: ScenarioEvaluation;
    runs: Run[];
  }[] = [];
  for (const scenario of cases) {
    if (!scenario.messages.length) {
      results.push({
        id: scenario.id,
        category: scenario.category,
        expected: scenario.expected,
        evaluation: {
          id: scenario.id,
          category: scenario.category,
          skipped: 'non_text_fixture',
          observedAction: 'none',
          structuralActionMatch: true,
          toneMatch: null,
          falsePositiveReply: false,
          directReplyExpected: false,
          latencyMs: null,
          uncertainty: 'none',
          requiresHumanReview: true,
        },
        runs: [],
      });
      continue;
    }
    const workspace = 'eval-' + uid() + '-' + scenario.id;
    const deletedIds = Array.isArray(scenario.context?.deletedMessageIds)
      ? (scenario.context!.deletedMessageIds as string[])
      : [];
    for (let i = 0; i < scenario.messages.length; i++) {
      const m = scenario.messages[i]!;
      const isLast = i === scenario.messages.length - 1 && !deletedIds.length;
      const r = await fetch(base + '/api/replay', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: m.id,
          workspace,
          actor: m.actor,
          actorId: m.actor,
          actorName: m.displayName ?? m.actor,
          text: m.text,
          mentions: m.mentions ?? [],
          replyTo: m.replyTo,
          quote: m.quote,
          bot: m.bot ?? m.kind === 'bot',
          direct: m.direct ?? false,
          kind: m.kind === 'bot' ? 'created' : (m.kind ?? 'created'),
          revision: m.revision ?? 1,
          schedule: isLast,
        }),
      });
      if (!r.ok) throw new Error('replay_ingest_failed');
    }
    for (const delId of deletedIds) {
      const orig = scenario.messages.find((m) => m.id === delId);
      const r = await fetch(base + '/api/replay', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: delId,
          workspace,
          actor: orig?.actor ?? 'a',
          actorId: orig?.actor ?? 'a',
          actorName: orig?.displayName ?? orig?.actor ?? 'a',
          text: '',
          kind: 'deleted',
          revision: (orig?.revision ?? 1) + 1,
          schedule: false,
        }),
      });
      if (!r.ok) throw new Error('replay_delete_failed');
    }
    let runs: Run[] = [];
    if (!deletedIds.length) {
      await new Promise((r) => setTimeout(r, config.behavior.debounceMs + 100));
      for (let i = 0; i < 130; i++) {
        const r = await fetch(
          base + '/api/runs?scope=' + encodeURIComponent('replay:' + workspace),
          { headers },
        );
        const rows = (await r.json()).items as { value: Run }[];
        runs = rows.map((row) => row.value);
        if (runs[0]?.endedAt || (i >= 2 && !runs.length)) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    const evaluation = evaluateRun(scenario, runs);
    results.push({
      id: scenario.id,
      category: scenario.category,
      expected: scenario.expected,
      evaluation,
      runs,
    });
    process.stdout.write(
      `Recorded ${scenario.id} (${evaluation.observedAction}, match=${evaluation.structuralActionMatch})\n`,
    );
  }
  const summary = summarizeEvaluation(results.map((r) => r.evaluation));
  await mkdir('.artifacts', { recursive: true });
  const outPath = '.artifacts/replay-' + Date.now() + '.json';
  await writeFile(
    outPath,
    JSON.stringify(
      {
        mode: 'shadow',
        summary,
        results,
        limitations:
          'Structural action/tone checks verify control flow and expected action set only. Conversational quality, grounding and humanlikeness still require human blind review.',
      },
      null,
      2,
    ),
  );
  process.stdout.write(JSON.stringify({ outPath, summary }, null, 2) + '\n');
}
