/** What the engine tells without being asked: who is being signed in, and what goes in the Log. */

import { eachFrame, token } from './api.js';
import { heardLog } from './log.js';
import { heardSignIn, renderSignIn } from './signin.js';
import { state } from './state.js';

/** For as long as this page is open. */
export async function listen() {
  for (;;) {
    try {
      const answer = await fetch('/v1/events', { headers: { Authorization: 'Bearer ' + token } });
      if (answer.status === 200) await eachFrame(answer, (frame) => (frame.type === 'log' ? heardLog : heardSignIn)(frame));
    } catch { /* The engine is gone, and `api` says that. */ }
    // What is still going on is told again at the start of the next answer.
    state.signingIn = [];
    renderSignIn();
    await new Promise((r) => { setTimeout(r, 1000); });
  }
}
