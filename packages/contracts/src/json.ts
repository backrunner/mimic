const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
export const wellFormed = (value: string) => !/[\uD800-\uDFFF]/u.test(value);
/** A UTF-16 budget may shorten a prefix but must never bisect a valid code point. */
export function unicodePrefix(value: string, maxLength: number) {
  const prefix = value.slice(0, maxLength);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}
export function strictJsonBytes(bytes: Uint8Array, maxBytes = 2 * 1024 * 1024) {
  if (bytes.byteLength > maxBytes)
    throw new Error('invalid_json_size_or_unicode');
  return strictJson(UTF8_DECODER.decode(bytes), maxBytes);
}
/** Parse untrusted JSON without ambiguous keys, prototype paths or unbounded nesting. */
export function strictJson(text: string, maxBytes = 2 * 1024 * 1024): unknown {
  if (!wellFormed(text) || Buffer.byteLength(text, 'utf8') > maxBytes)
    throw new Error('invalid_json_size_or_unicode');
  const len = text.length;
  let offset = 0,
    nodes = 0;
  const whitespace = () => {
    while (offset < len) {
      const code = text.charCodeAt(offset);
      if (code === 32 || code === 9 || code === 10 || code === 13) offset++;
      else break;
    }
  };
  const string = () => {
    const start = offset++;
    let escaped = false;
    while (offset < len) {
      const code = text.charCodeAt(offset++);
      if (code === 34) {
        if (!escaped) return text.slice(start + 1, offset - 1);
        const value: string = JSON.parse(text.slice(start, offset));
        if (!wellFormed(value)) throw new Error('invalid_json_unicode');
        return value;
      }
      if (code === 92) {
        escaped = true;
        offset++;
        continue;
      }
      if (code < 0x20) throw new Error('invalid_json');
    }
    throw new Error('invalid_json');
  };
  const number = () => {
    const start = offset;
    if (offset < len && text.charCodeAt(offset) === 45) offset++;
    if (offset >= len) throw new Error('invalid_json');
    const first = text.charCodeAt(offset);
    if (first === 48) {
      offset++;
    } else if (first >= 49 && first <= 57) {
      offset++;
      while (offset < len) {
        const c = text.charCodeAt(offset);
        if (c >= 48 && c <= 57) offset++;
        else break;
      }
    } else throw new Error('invalid_json');
    if (offset < len && text.charCodeAt(offset) === 46) {
      offset++;
      const fracStart = offset;
      while (offset < len) {
        const c = text.charCodeAt(offset);
        if (c >= 48 && c <= 57) offset++;
        else break;
      }
      if (offset === fracStart) throw new Error('invalid_json');
    }
    if (offset < len) {
      const exp = text.charCodeAt(offset);
      if (exp === 101 || exp === 69) {
        offset++;
        if (offset < len) {
          const sign = text.charCodeAt(offset);
          if (sign === 43 || sign === 45) offset++;
        }
        const expStart = offset;
        while (offset < len) {
          const c = text.charCodeAt(offset);
          if (c >= 48 && c <= 57) offset++;
          else break;
        }
        if (offset === expStart) throw new Error('invalid_json');
      }
    }
    const result = Number(text.slice(start, offset));
    if (!Number.isFinite(result)) throw new Error('invalid_json_number');
    return result;
  };
  const value = (depth: number): unknown => {
    if (depth > 32 || ++nodes > 100000)
      throw new Error('json_complexity_exceeded');
    whitespace();
    if (offset >= len) throw new Error('invalid_json');
    const code = text.charCodeAt(offset);
    if (code === 34) return string();
    if (code === 123) {
      offset++;
      const result: Record<string, unknown> = {},
        keys = new Set<string>();
      whitespace();
      if (offset < len && text.charCodeAt(offset) === 125) {
        offset++;
        return result;
      }
      while (true) {
        whitespace();
        if (offset >= len || text.charCodeAt(offset) !== 34)
          throw new Error('invalid_json');
        const key = string();
        if (keys.has(key)) throw new Error('duplicate_json_key');
        if (key === '__proto__' || key === 'prototype' || key === 'constructor')
          throw new Error('unsafe_json_key');
        keys.add(key);
        whitespace();
        if (offset >= len || text.charCodeAt(offset++) !== 58)
          throw new Error('invalid_json');
        result[key] = value(depth + 1);
        whitespace();
        if (offset >= len) throw new Error('invalid_json');
        const separator = text.charCodeAt(offset++);
        if (separator === 125) return result;
        if (separator !== 44) throw new Error('invalid_json');
      }
    }
    if (code === 91) {
      offset++;
      const result: unknown[] = [];
      whitespace();
      if (offset < len && text.charCodeAt(offset) === 93) {
        offset++;
        return result;
      }
      while (true) {
        result.push(value(depth + 1));
        whitespace();
        if (offset >= len) throw new Error('invalid_json');
        const separator = text.charCodeAt(offset++);
        if (separator === 93) return result;
        if (separator !== 44) throw new Error('invalid_json');
      }
    }
    if (code === 116 && text.startsWith('true', offset)) {
      offset += 4;
      return true;
    }
    if (code === 102 && text.startsWith('false', offset)) {
      offset += 5;
      return false;
    }
    if (code === 110 && text.startsWith('null', offset)) {
      offset += 4;
      return null;
    }
    return number();
  };
  const result = value(0);
  whitespace();
  if (offset !== len) throw new Error('invalid_json');
  return result;
}
