/** Why what isn't ready isn't. The engine finds out, and that takes longer than the table does. */

import { api } from './api.js';
import { onScreen, paintOutput } from './result.js';
import { waitingIn } from './table.js';

/** So many namespaces in one question. What is known of those is there while it asks about the next. */
const NAMESPACES = 8;

/** Ask about the rows of a table that may need it, and put the answers under them. Nothing comes of it when it fails: the Log has that. */
export async function askWhy(res) {
  res.why ||= new Map();
  const spaces = new Map();
  for (const [key, object] of waitingIn(res.table)) {
    const { namespace = '' } = object;
    spaces.set(namespace, [...(spaces.get(namespace) || []), { key, object }]);
  }
  const all = [...spaces.values()];
  while (all.length > 0 && res.tab.result === res) {
    const some = all.splice(0, NAMESPACES).flat();
    const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/why', { objects: some.map((one) => one.object) });
    if (r.status !== 200) return;
    some.forEach(({ key }, i) => { if (r.body.why[i]) res.why.set(key, r.body.why[i]); else res.why.delete(key); });
    if (onScreen(res)) paintOutput(res);
  }
}
