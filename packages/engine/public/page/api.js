/** The token, and every request this page makes. */

import { fromLiteral, setSync } from './command-bar.js';

export const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';

/** Whether the last request reached the service. Only used to report the change once. */
let reachable = true;

export async function api(method, url, body) {
  const headers = { Authorization: 'Bearer ' + token };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    /*
      The service is not answering. Every caller already shows its own banner, but those are
      per-action, small, and sit inside whichever pane you were using -- while the header went on
      naming a kubectl version and the status line went on saying "in sync", so a page whose
      engine had stopped looked healthy and simply had dead buttons. Reported once, here, where
      every request passes, and sticky until something succeeds.
    */
    if (reachable) {
      reachable = false;
      setSync('bad', 'the service is not answering: it may have stopped. Restart it, then reload this page.');
    }
    /*
      The reason, not the browser's word for it. Callers surface `reason` in their own banners,
      and "Failed to fetch" is what a browser says, not something a person can act on. Every one
      of those banners now says the same actionable thing, and the browser's text is kept on the
      end for anyone reading a bug report.
    */
    return {
      status: 0,
      body: {
        error: 'unreachable',
        reason: 'the service is not answering: it may have stopped. Restart it, then reload this page. ('
          + String(e && e.message) + ')',
      },
    };
  }
  // It answered, whatever it answered: a 404 still means the service is there.
  if (!reachable) {
    reachable = true;
    setSync('ok', 'the service is answering again');
    // Put the real status back. `fromLiteral` and not `load`: load() focuses the command line,
    // and a service coming back should not snatch the cursor out of whatever you were typing in.
    fromLiteral();
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

/*
  Why a request failed, in the service's own words where it has any.

  A 413 has none: the body limit is the HTTP server's and it answers before any route of ours
  runs, so nothing on the other end has looked at the manifest to say what is wrong with it.
  That is the one status this page has to explain for itself.
*/
export const whyFailed = (r) => (r.body && r.body.reason)
  || (r.status === 413 ? 'this manifest is larger than the service will accept in one request' : '')
  || 'the service answered ' + r.status;

/** What kubectl says is wrong. If it can't reach the cluster, it logs that five times before it says so. */
export const complaint = (stderr) => stderr.split('\n').filter((line) => line.trim() !== '' && !/^[IWEF]\d{4} /.test(line));

/**
 * Read an NDJSON body to its end. Split on newlines, because a read boundary falls wherever the
 * network put it and half a line is not a frame.
 */
export async function eachFrame(answer, take) {
  const reader = answer.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const step = await reader.read();
    if (step.value !== undefined) buffer += decoder.decode(step.value, { stream: true });
    for (let cut = buffer.indexOf('\n'); cut !== -1; cut = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
      await take(frame);
    }
    if (step.done) return;
  }
}
