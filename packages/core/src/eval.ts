import { z } from 'zod';
import type { Run } from '../../contracts/src/index.js';

export const evalMessageSchema = z.object({
  id: z.string().min(1).max(200),
  actor: z.string().min(1).max(120),
  displayName: z.string().max(120).optional(),
  text: z.string().max(16000).default(''),
  mentions: z.array(z.string()).optional(),
  replyTo: z.string().optional(),
  quote: z
    .object({
      actorId: z.string().optional(),
      text: z.string(),
      sourceId: z.string().optional(),
    })
    .optional(),
  kind: z.enum(['created', 'edited', 'deleted', 'bot']).optional(),
  revision: z.number().int().positive().optional(),
  bot: z.boolean().optional(),
  direct: z.boolean().optional(),
});

export const evalScenarioSchema = z.object({
  id: z.string().min(1),
  category: z.string().default('general'),
  visibility: z.string().default('full_window'),
  messages: z.array(evalMessageSchema),
  context: z.record(z.string(), z.unknown()).optional(),
  expected: z
    .object({
      allowedActions: z
        .array(z.enum(['reply', 'silence', 'defer', 'react']))
        .default([]),
      targetActors: z.array(z.string()).optional(),
      tone: z.string().optional(),
      must: z.array(z.string()).optional(),
      mustNot: z.array(z.string()).optional(),
    })
    .passthrough(),
});

export type EvalScenario = z.infer<typeof evalScenarioSchema>;

export interface ScenarioEvaluation {
  id: string;
  category: string;
  skipped?: string;
  observedAction: 'reply' | 'react' | 'silence' | 'defer' | 'none';
  observedTone?: string;
  observedStatus?: Run['status'];
  reason?: string;
  structuralActionMatch: boolean;
  toneMatch: boolean | null;
  falsePositiveReply: boolean;
  directReplyExpected: boolean;
  latencyMs: number | null;
  uncertainty: 'native' | 'unknown' | 'none';
  requiresHumanReview: true;
}

export function evaluateRun(
  scenario: EvalScenario,
  runs: Run[],
): ScenarioEvaluation {
  const latest = runs[0];
  let observedAction: ScenarioEvaluation['observedAction'] = 'none';
  if (!latest) observedAction = 'silence';
  else if (latest.status === 'sent' || latest.status === 'shadow')
    observedAction = latest.action === 'react' ? 'react' : 'reply';
  else if (latest.status === 'deferred') observedAction = 'defer';
  else observedAction = 'silence';

  const allowed = scenario.expected.allowedActions;
  const structuralActionMatch = allowed.length
    ? allowed.includes(
        observedAction as 'reply' | 'silence' | 'defer' | 'react',
      )
    : true;
  const replied = observedAction === 'reply' || observedAction === 'react';
  const falsePositiveReply =
    replied &&
    allowed.length > 0 &&
    !allowed.includes('reply') &&
    !allowed.includes('react');
  const directReplyExpected = allowed.length === 1 && allowed[0] === 'reply';
  const toneMatch =
    scenario.expected.tone && replied
      ? latest?.tone === scenario.expected.tone
      : null;
  const answerValues = Object.values(latest?.answers ?? {});
  const uncertainty: ScenarioEvaluation['uncertainty'] = !answerValues.length
    ? 'none'
    : answerValues.some((a) => a.uncertainty === 'unknown')
      ? 'unknown'
      : 'native';
  const latencyMs =
    latest?.endedAt !== undefined
      ? Math.max(0, latest.endedAt - latest.at)
      : null;

  return {
    id: scenario.id,
    category: scenario.category,
    observedAction,
    observedTone: latest?.tone,
    observedStatus: latest?.status,
    reason: latest?.reason,
    structuralActionMatch,
    toneMatch,
    falsePositiveReply,
    directReplyExpected,
    latencyMs,
    uncertainty,
    requiresHumanReview: true,
  };
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

export function summarizeEvaluation(results: ScenarioEvaluation[]) {
  const evaluated = results.filter((r) => !r.skipped);
  const skipped = results.length - evaluated.length;
  const matched = evaluated.filter((r) => r.structuralActionMatch).length;
  const falsePositives = evaluated.filter((r) => r.falsePositiveReply).length;
  const directExpected = evaluated.filter((r) => r.directReplyExpected);
  const directMatched = directExpected.filter(
    (r) => r.observedAction === 'reply',
  ).length;
  const toneChecked = evaluated.filter((r) => r.toneMatch !== null);
  const toneMatched = toneChecked.filter((r) => r.toneMatch === true).length;
  const latencies = evaluated
    .map((r) => r.latencyMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  const byCategory: Record<
    string,
    { total: number; matched: number; falsePositives: number }
  > = {};
  for (const item of evaluated) {
    const bucket = (byCategory[item.category] ??= {
      total: 0,
      matched: 0,
      falsePositives: 0,
    });
    bucket.total++;
    if (item.structuralActionMatch) bucket.matched++;
    if (item.falsePositiveReply) bucket.falsePositives++;
  }
  return {
    total: results.length,
    evaluated: evaluated.length,
    skipped,
    structuralActionMatchRate: evaluated.length
      ? Number((matched / evaluated.length).toFixed(4))
      : null,
    falsePositiveReplies: falsePositives,
    directReplyRecall: directExpected.length
      ? Number((directMatched / directExpected.length).toFixed(4))
      : null,
    toneMatchRate: toneChecked.length
      ? Number((toneMatched / toneChecked.length).toFixed(4))
      : null,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    nativeDecisionRuns: evaluated.filter((r) => r.uncertainty === 'native')
      .length,
    unknownDecisionRuns: evaluated.filter((r) => r.uncertainty === 'unknown')
      .length,
    byCategory,
    requiresHumanReview: true,
  };
}
