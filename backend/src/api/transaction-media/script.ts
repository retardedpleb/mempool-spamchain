export type ScriptToken = number | Buffer;

/** Parse pushes without interpreting bytes inside pushed data as opcodes. */
export function readScript(bytes: Buffer): ScriptToken[] {
  const tokens: ScriptToken[] = [];
  for (let i = 0; i < bytes.length;) {
    const op = bytes[i++];
    if (op === 0) {
      tokens.push(Buffer.alloc(0));
    } else if (op <= 78) {
      let size = op;
      const width = op === 76 ? 1 : op === 77 ? 2 : op === 78 ? 4 : 0;
      if (width) {
        if (i + width > bytes.length) { return []; }
        size = bytes.readUIntLE(i, width);
        i += width;
      }
      if (i + size > bytes.length) { return []; }
      tokens.push(bytes.subarray(i, i + size));
      i += size;
    } else {
      tokens.push(op);
    }
  }
  return tokens;
}

export function pushedData(token: ScriptToken): Buffer | undefined {
  if (Buffer.isBuffer(token)) { return token; }
  if (token >= 81 && token <= 96) { return Buffer.from([token - 80]); }
  return undefined;
}
