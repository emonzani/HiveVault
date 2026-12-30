/**
 * Fast token estimate without a tokenizer. Used for budgets, not for billing.
 * Calibrated for Qwen-family BPE on Italian/English prose: ~3.6 chars per token,
 * with a correction for digits and punctuation (they tokenize densely).
 * The real count from llama-server (/tokenize) replaces it where precision matters.
 */
export function estimateTokens(text: string): number {
  return tokensFor(text.length, denseChars(text));
}

/** The estimate for a text of `length` characters, `dense` of them digits or punctuation. Both add up over the parts of a text. */
export function tokensFor(length: number, dense: number): number {
  return length ? Math.max(1, Math.ceil((length - dense) / 3.6 + dense / 1.5)) : 0;
}

export function denseChars(text: string): number {
  let dense = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // digits and ASCII punctuation
    if ((c >= 48 && c <= 57) || (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) {
      dense++;
    }
  }
  return dense;
}
