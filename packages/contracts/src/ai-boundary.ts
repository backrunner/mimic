import { z } from 'zod';
import type {
  Answers,
  ChatMessage,
  Generation,
  Question,
  ToolDefinition,
} from './index.js';
import { strictJson, wellFormed } from './json.js';

export const toolName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/);
const callId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.:-]+$/);
const text = z.string().max(64000).refine(wellFormed, 'invalid_unicode');
const wireCall = z
  .object({
    id: callId,
    type: z.literal('function'),
    function: z.object({ name: toolName, arguments: text.max(40000) }).strict(),
  })
  .strict();
const message = z
  .object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: text.nullable(),
    tool_calls: z.array(wireCall).min(1).max(6).optional(),
    tool_call_id: callId.optional(),
    reasoning_content: text.optional(),
  })
  .strict();

export function toolArguments(text: string): Record<string, unknown> {
  const value = strictJson(text, 160000);
  if (!value || Array.isArray(value) || typeof value !== 'object')
    throw new Error('tool_arguments_object_required');
  return value as Record<string, unknown>;
}

export function assertQuestions(questions: Question[]) {
  if (questions.length > 40) throw new Error('question_limit');
  const names = new Set<string>();
  for (const question of questions) {
    if (
      !/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(question.name) ||
      ['constructor', 'prototype', '__proto__'].includes(question.name)
    )
      throw new Error('invalid_question_name');
    if (names.has(question.name)) throw new Error('duplicate_question');
    names.add(question.name);
  }
}

export function assertTranscript(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  maxContentChars = 64000,
) {
  z.array(
    message.extend({
      content: z
        .string()
        .max(maxContentChars)
        .refine(wellFormed, 'invalid_unicode')
        .nullable(),
    }),
  )
    .max(200)
    .parse(messages);
  const names = new Set<string>();
  for (const tool of tools) {
    z.object({
      type: z.literal('function'),
      function: z
        .object({
          name: toolName,
          description: text,
          parameters: z.record(z.string(), z.unknown()),
        })
        .strict(),
    })
      .strict()
      .parse(tool);
    if (names.has(tool.function.name))
      throw new Error('duplicate_tool_definition');
    names.add(tool.function.name);
  }
  const seen = new Set<string>(),
    pending = new Set<string>();
  let started = false;
  for (const row of messages) {
    if (row.role === 'system') {
      if (started) throw new Error('late_system_message');
    } else started = true;
    if (
      row.role !== 'assistant' &&
      (row.tool_calls || row.reasoning_content !== undefined)
    )
      throw new Error('invalid_message_authority');
    if (row.role !== 'tool' && row.tool_call_id !== undefined)
      throw new Error('invalid_tool_result');
    if (row.role === 'tool') {
      if (!row.tool_call_id || !pending.delete(row.tool_call_id))
        throw new Error('orphan_tool_result');
    } else {
      if (pending.size) throw new Error('missing_tool_results');
      for (const call of row.tool_calls ?? []) {
        if (seen.has(call.id)) throw new Error('duplicate_tool_call');
        seen.add(call.id);
        pending.add(call.id);
        toolArguments(call.function.arguments);
      }
    }
  }
  if (pending.size) throw new Error('missing_tool_results');
}

export function checkedGeneration(
  value: Generation,
  tools: ToolDefinition[],
): Generation {
  const result = z
    .object({
      content: text,
      toolCalls: z
        .array(
          z
            .object({ id: callId, name: toolName, arguments: text.max(40000) })
            .strict(),
        )
        .max(6),
      assistant: message,
    })
    .strict()
    .parse(value);
  if (
    result.assistant.role !== 'assistant' ||
    result.assistant.tool_call_id !== undefined
  )
    throw new Error('invalid_generation_authority');
  if ((result.assistant.content ?? '') !== result.content)
    throw new Error('generation_content_mismatch');
  const wire = (result.assistant.tool_calls ?? []).map((call) => ({
    id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
  }));
  if (JSON.stringify(wire) !== JSON.stringify(result.toolCalls))
    throw new Error('generation_calls_mismatch');
  const names = new Set(tools.map((tool) => tool.function.name)),
    ids = new Set<string>();
  for (const call of result.toolCalls) {
    if (!names.has(call.name)) throw new Error('tool_not_allowed');
    if (ids.has(call.id)) throw new Error('duplicate_tool_call');
    ids.add(call.id);
    toolArguments(call.arguments);
  }
  return result;
}

export function checkedAnswers(
  answers: Answers,
  questions: Question[],
): Answers {
  if (
    Object.keys(answers).length !== questions.length ||
    questions.some((question) => !Object.hasOwn(answers, question.name))
  )
    throw new Error('decision_answer_set_mismatch');
  for (const question of questions) {
    const answer = answers[question.name];
    if (!answer || answer.type !== question.type)
      throw new Error('decision_type_mismatch');
    if (question.type === 'predicate' && typeof answer.value !== 'boolean')
      throw new Error('decision_type_mismatch');
    if (
      question.type === 'choice' &&
      (typeof answer.value !== 'string' ||
        !question.choices ||
        !Object.hasOwn(question.choices, answer.value))
    )
      throw new Error('decision_out_of_range');
    if (answer.uncertainty !== 'native' && answer.uncertainty !== 'unknown')
      throw new Error('invalid_decision_uncertainty');
    if (
      answer.uncertainty === 'unknown' &&
      (answer.probability !== undefined || answer.probabilities !== undefined)
    )
      throw new Error('invalid_decision_uncertainty');
    if (answer.probability !== undefined) {
      z.number().min(0).max(1).parse(answer.probability);
      if (
        question.type !== 'predicate' ||
        answer.value !== answer.probability >= 0.5
      )
        throw new Error('decision_probability_mismatch');
    }
    if (answer.probabilities !== undefined) {
      const distribution = z
        .record(z.string(), z.number().min(0).max(1))
        .parse(answer.probabilities);
      if (
        question.type !== 'choice' ||
        Object.keys(distribution).length !==
          Object.keys(question.choices ?? {}).length ||
        Object.keys(distribution).some(
          (key) => !Object.hasOwn(question.choices!, key),
        ) ||
        Math.abs(
          Object.values(distribution).reduce(
            (sum, probability) => sum + probability,
            0,
          ) - 1,
        ) > 0.02
      )
        throw new Error('invalid_distribution');
    }
  }
  return answers;
}
