import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { nclCommand } from './launcher-command.js';

describe('nclCommand', () => {
  it('names the launcher in the checkout, standalone or embedded in a host', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-command-'));
    try {
      expect(nclCommand(root)).toBe(path.join(root, 'bin/ncl'));
      fs.mkdirSync(path.join(root, 'packages/nanoclaw/bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'packages/nanoclaw/bin/ncl'), '');
      expect(nclCommand(root)).toBe(path.join(root, 'packages/nanoclaw/bin/ncl'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('quotes a path the shell would split', () => {
    expect(nclCommand("/my host's")).toBe("'/my host'\\''s/bin/ncl'");
  });
});
