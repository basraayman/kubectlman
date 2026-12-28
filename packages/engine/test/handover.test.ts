import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const read = (name: string) => fs.readFileSync(new URL(name, root), 'utf8').replaceAll('\r\n', '\n');

describe('what the next one to work on this gets to read', () => {
  it('is one file, and Claude is sent to it', () => {
    expect(fs.readdirSync(root).filter((f) => f.endsWith('.md')).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'README.md', 'SECURITY.md']);
    expect(read('CLAUDE.md')).toMatch(/^@AGENTS\.md$/m);
    expect(read('CLAUDE.md').length).toBeLessThan(400);
  });

  it('names only files that are there', () => {
    const named = [...read('AGENTS.md').matchAll(/`((?:packages|scripts|docs|\.github)\/[^`\s]*)`/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((f) => !fs.existsSync(new URL(f, root)))).toEqual([]);
  });

  it('has under Open only what is still open', () => {
    const open = read('AGENTS.md').split('\n## Open\n')[1];
    expect(open).toBeDefined();
    expect(open!.split('\n').filter((l) => /\[x\]|~~|✅|\b(?:done|fixed|finished|closed|shipped)\b[.:]?$/i.test(l))).toEqual([]);
  });
});
