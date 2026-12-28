import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const readme = fs.readFileSync(new URL('README.md', root), 'utf8').replaceAll('\r\n', '\n');

/*
 * A browser opens a closed section for something inside it, and not for its heading, which is in sight
 * already. So each section has a name inside it, and links go there. GitHub puts `user-content-` before
 * a name. Its script also finds a link without that, but then only scrolls to it.
 */
describe('the README', () => {
  const sections = [...readme.matchAll(/^<details>\n<summary><h3>(.+)<\/h3><\/summary>\n<a name="(.+)"><\/a>\n\n/gm)].map(([, title, name]) => ({ title, name }));
  const links = [...readme.matchAll(/\[([^\]]+)\]\(#([^)]+)\)/g)].map(([, words, to]) => ({ words, to }));

  it('has every section in the index, in order, and closed', () => {
    expect(sections.length).toBe(readme.match(/<details/g)!.length);
    const index = readme.split('\n## Index\n')[1]!.split('\n[![')[0]!;
    expect([...index.matchAll(/\[([^\]]+)\]\(#user-content-([^)]+)\)/g)].map(([, title, name]) => ({ title, name }))).toEqual(sections);
  });

  it('has no link that goes nowhere', () => {
    const there = ['index', ...sections.map(({ name }) => `user-content-${name}`)];
    expect(links.filter(({ to }) => !there.includes(to!))).toEqual([]);
    const files = [...readme.matchAll(/\]\((?!#|https:)([^)]+)\)/g)].map(([, file]) => file!);
    expect(files.length).toBeGreaterThan(5);
    expect(files.filter((file) => !fs.existsSync(fileURLToPath(new URL(file, root))))).toEqual([]);
  });
});
