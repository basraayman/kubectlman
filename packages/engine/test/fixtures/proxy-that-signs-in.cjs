/**
 * `kubectl proxy`, as far as signing in goes: the first request starts the program that the
 * kubeconfig names, on the terminal if there is one, and what it gives is kept. When it fails, the
 * request does, in kubectl's words, and the next one starts it again. The kubeconfig is in JSON.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

module.exports = (argv, answer) => {
  const word = (flag) => (argv.find((w) => w.startsWith(flag)) || '').slice(flag.length);
  const users = process.env.KUBECONFIG.split(path.delimiter).filter((f) => fs.existsSync(f)).flatMap((file) => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).users; } catch { return []; }
  });
  const { command } = (users.find((u) => u.name === word('--context=')) || { user: {} }).user.exec || {};
  const allowed = word('--kuberc=') && fs.readFileSync(word('--kuberc='), 'utf8').includes('/' + command);
  let signedIn;
  const signIn = () => (signedIn = signedIn || new Promise((done) => {
    if (command === undefined || !allowed) return done(true);
    const program = spawn(command, [], { stdio: [process.stdin.isTTY ? 'inherit' : 'ignore', 'ignore', 'inherit'] });
    program.on('exit', (code) => { if (code !== 0) signedIn = undefined; done(code === 0); });
  }));
  const server = http.createServer(async (request, response) => {
    if (await signIn()) return answer(request, response);
    const why = `getting credentials: exec: executable ${command} failed with exit code 1`;
    process.stderr.write(`E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: ${why}\n`);
    response.statusCode = 500;
    response.end(why);
  });
  server.listen(0, '127.0.0.1', () => console.log('Starting to serve on 127.0.0.1:' + server.address().port));
};
