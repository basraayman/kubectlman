import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const readme = fs.readFileSync(new URL('README.md', root), 'utf8').replaceAll('\r\n', '\n');

/*
 * On GitHub, a link in the index has to open its section and put the heading in sight. Those are two
 * different things. The browser opens a closed section for something inside it, and not for its heading.
 * GitHub's own script then scrolls to what the link names, to right below the bar at the top, and with
 * the heading above that, the bar would cover it.
 *
 * So each section has two names. A browser first looks for a name exactly as the link has it, and the
 * script decodes the link before it looks. `open%2dhelm` is inside the section and `open-helm` is the
 * section itself. GitHub puts `user-content-` before both, and the link needs that too.
 */
describe('the README', () => {
  const sections = [...readme.matchAll(/^<details id="open-(.+)">\n<summary><h3>(.+)<\/h3><\/summary>\n<a name="open%2d\1"><\/a>\n\n/gm)].map(([, name, title]) => ({ title, name }));
  const links = [...readme.matchAll(/\[([^\]]+)\]\(#([^)]+)\)/g)].map(([, words, to]) => ({ words, to }));

  it('has every section in the index, in order, and closed', () => {
    expect(sections.length).toBe(readme.match(/<details/g)!.length);
    const index = readme.split('\n## Index\n')[1]!.split('\n[![')[0]!;
    expect([...index.matchAll(/\[([^\]]+)\]\(#user-content-open%2d([^)]+)\)/g)].map(([, title, name]) => ({ title, name }))).toEqual(sections);
  });

  it('has no link that goes nowhere', () => {
    const there = ['index', ...sections.map(({ name }) => `user-content-open%2d${name}`)];
    expect(links.filter(({ to }) => !there.includes(to!))).toEqual([]);
    const files = [...readme.matchAll(/\]\((?!#|https:)([^)]+)\)/g)].map(([, file]) => file!);
    expect(files.length).toBeGreaterThan(5);
    expect(files.filter((file) => !fs.existsSync(fileURLToPath(new URL(file, root))))).toEqual([]);
  });
});
