// Escape values before joining renderer-owned lines. This includes both
// ESC-prefixed terminal sequences and single-code-point C1 controls.
export function escapeTerminalValue(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    if (char === '\n') return '\\n';
    if (char === '\r') return '\\r';
    if (char === '\t') return '\\t';
    const hex = char.codePointAt(0)!.toString(16);
    return hex.length > 4 ? '\\u{' + hex + '}' : '\\u' + hex.padStart(4, '0');
  });
}
