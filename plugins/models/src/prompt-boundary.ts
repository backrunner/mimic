import { wellFormed } from '../../../packages/contracts/src/json.js';
/** Only model codecs know their chat-control spelling. Never concatenate role templates. */
export function literalPromptText(text: string): string {
  if (!wellFormed(text)) throw new Error('invalid_prompt_unicode');
  // Use normalization only to detect obfuscation; preserve ordinary multilingual text.
  const probe = text
    .normalize('NFKC')
    .replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '');
  const control =
    /<\|[^<>]{1,128}\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:s|bos|eos|start_of_turn|end_of_turn)>/i;
  if (!control.test(probe)) return text;
  return text.replace(
    /[<\[＜［]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

export function literalPromptData(value: unknown, depth = 0): unknown {
  if (depth > 32) throw new Error('prompt_complexity_exceeded');
  if (typeof value === 'string') return literalPromptText(value);
  if (Array.isArray(value))
    return value.map((item) => literalPromptData(item, depth + 1));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (literalPromptText(key) !== key)
          throw new Error('unsafe_prompt_key');
        return [key, literalPromptData(item, depth + 1)];
      }),
    );
  return value;
}
