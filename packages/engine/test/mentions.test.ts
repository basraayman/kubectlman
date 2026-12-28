import { describe, expect, it } from 'vitest';
import { placesIn, settingsOf, type Here } from '../src/map/mentions.js';
import { work } from './work.js';

const here: Here = { namespace: 'shop', services: new Set(['cart', 'redis', 'postgres', 'kafka', 'web']), spaces: new Set(['shop', 'identity', 'dev']) };
/** What the value of a setting names. */
const named = (text: string, setting = 'X_URL') => placesIn(text, here, setting);
/** What a file names. */
const inFile = (text: string) => placesIn(text, here);
const service = (name: string, more = {}) => ({ service: name, namespace: 'shop', ...more });

describe('what a setting names', () => {
  it('is a Service, in every way there is to write one', () => {
    expect(named('http://cart')).toEqual([service('cart', { scheme: 'http' })]);
    expect(named('http://cart:8080/api?x=1#y')).toEqual([service('cart', { scheme: 'http', port: 8080 })]);
    expect(named('HTTP://Cart/')).toEqual([service('cart', { scheme: 'http' })]);
    for (const name of ['cart.shop', 'cart.shop.svc', 'cart.shop.svc.cluster.local', 'cart.shop.svc.cluster.local.', 'cart.shop.svc.corp.example']) {
      expect([name, named(`http://${name}:80`)]).toEqual([name, [service('cart', { scheme: 'http', port: 80 })]]);
      expect([name, named(`${name}:80`)]).toEqual([name, [service('cart', { port: 80 })]]);
    }
    expect(named('jdbc:postgresql://postgres:5432/app')).toEqual([service('postgres', { scheme: 'postgresql', port: 5432 })]);
    expect(named('redis:6379')).toEqual([service('redis', { port: 6379 })]);
  });

  it('is a Service when the whole value is its name', () => {
    expect(named('postgres', 'DB_HOST')).toEqual([service('postgres')]);
    expect(named(' postgres\n', 'UPSTREAM')).toEqual([service('postgres')]);
    expect(named('postgres', 'PGHOST')).toEqual([service('postgres')]);
    expect(named('postgres', '-h')).toEqual([service('postgres')]);
    expect(named('cart', 'CART_SERVICE')).toEqual([service('cart')]);
    // A word is only a word: none of these is about where it is.
    for (const setting of ['DB_DRIVER', 'POSTGRES_USER', 'COMPONENT', 'APP', 'CACHE', 'DD_SERVICE', 'OTEL_SERVICE_NAME', 'service', 'POD_NAMESPACE', 'ns', '-m', '-c', '']) expect([setting, named('postgres', setting)]).toEqual([setting, []]);
    expect(named('debug', 'LOG_LEVEL')).toEqual([]);
    expect(named('use postgres here', 'NOTE')).toEqual([]);
  });

  it('is one pod of a Service too, and each place once', () => {
    expect(named('kafka-0.kafka:9092,kafka-1.kafka:9092', 'BROKERS')).toEqual([service('kafka', { port: 9092 })]);
    expect(named('mongodb://u:p@redis-0.redis:1,redis-1.redis:1/db?replicaSet=x')).toEqual([service('redis', { scheme: 'mongodb', port: 1 })]);
    expect(named('http://cart:80,http://web:81')).toEqual([service('cart', { scheme: 'http', port: 80 }), service('web', { scheme: 'http', port: 81 })]);
  });

  it('is one that is not there, when the address can only be in here', () => {
    expect(named('http://carts')).toEqual([service('carts', { scheme: 'http' })]);
    expect(named('carts.shop.svc:80')).toEqual([service('carts', { port: 80 })]);
    // Without anything that says it's an address there is no telling.
    expect(named('carts', 'CART_HOST')).toEqual([]);
    expect(named('carts:80')).toEqual([]);
  });

  it('is something in another namespace', () => {
    const auth = { service: 'auth', namespace: 'identity' };
    expect(named('http://auth.identity.svc:8080')).toEqual([{ ...auth, scheme: 'http', port: 8080 }]);
    expect(named('http://auth.identity')).toEqual([{ ...auth, scheme: 'http' }]);
    expect(named('auth.elsewhere.svc.cluster.local')).toEqual([{ service: 'auth', namespace: 'elsewhere' }]);
    // These two end like a namespace here, and are on the internet.
    expect(named('https://web.dev/blog')).toEqual([{ host: 'web.dev', scheme: 'https' }]);
    expect(named('https://example.shop')).toEqual([{ host: 'example.shop', scheme: 'https' }]);
  });

  it('is a host outside of the cluster', () => {
    expect(named('https://api.stripe.com/v1/charges')).toEqual([{ host: 'api.stripe.com', scheme: 'https' }]);
    expect(named('smtp.example.org:587', 'SMTP_SERVER')).toEqual([{ host: 'smtp.example.org', port: 587 }]);
    expect(named('db.abc.eu-west-1.rds.amazonaws.com', 'DB_HOST')).toEqual([{ host: 'db.abc.eu-west-1.rds.amazonaws.com' }]);
    expect(named('http://10.1.2.3:80')).toEqual([{ host: '10.1.2.3', scheme: 'http', port: 80 }]);
    for (const [setting, value] of [['VERSION', '1.2.3'], ['MAIN_CLASS', 'com.example.App'], ['COOKIE_DOMAIN', 'shop.example.com'], ['IMAGE', 'ghcr.io/shop/web:1.8'], ['SERVER_PORT', '8080']]) {
      expect([setting, named(value!, setting)]).toEqual([setting, []]);
    }
  });

  it('is nothing for the machine itself, or for what is filled in later', () => {
    for (const value of ['http://localhost:80', 'http://127.0.0.1', 'http://0.0.0.0:80', 'http://[::1]:80', 'http://$(HOST):80', 'http://{{host}}/', 'http://*:80', 'http://', '://', 'unix:///var/run/x.sock', '', 'http://169.254.169.254/latest']) {
      expect([value, named(value)]).toEqual([value, []]);
    }
  });
});

describe('what a file names', () => {
  it('is an address in it, and not a word', () => {
    expect(inFile('upstream back {\n  server cart:8080;\n}\nproxy_pass http://web;\n')).toEqual([service('cart', { port: 8080 }), service('web', { scheme: 'http' })]);
    expect(inFile('# the cart is behind redis\ncart = yes\n')).toEqual([]);
    expect(inFile('{"db":"postgres.shop.svc"}')).toEqual([service('postgres')]);
  });

  it('is nothing on the internet: a file is full of links', () => {
    expect(inFile('# see https://nginx.org/en/docs and http://carts\n')).toEqual([]);
    expect(inFile('issuer: http://auth.identity.svc\n')).toEqual([{ service: 'auth', namespace: 'identity', scheme: 'http' }]);
  });

  it('is found without delay in a megabyte without an end', () => {
    const texts = ['a'.repeat(1e6), 'a.'.repeat(5e5), 'http:'.repeat(2e5), '://'.repeat(3e5), 'a@'.repeat(5e5), `http://${'a@'.repeat(5e5)}`, 'http://a,'.repeat(1e5)];
    expect(work(() => texts.forEach((text) => inFile(text)))).toBeLessThan(2000);
  });
});

describe('a password next to it', () => {
  it('never comes along', () => {
    // Each of these has `hunter` or `4711` in the part that nobody may see.
    for (const value of [
      'redis://:hunter2@redis:6379/0', 'postgres://hunter:4711@postgres:5432/app', 'postgres://admin:hunter/4711@postgres:5432/app',
      'postgres://hunter:4711/x@postgres:5432', 'postgres://hunter:4711=@postgres:5432', 'postgres://hunter:4711,x@postgres:5432', 'redis://hunter/x@redis:6379',
      'redis://:web:4711@redis:6379', 'web:4711@redis:6379', 'hunter:4711@tcp(postgres:5432)/db', 'amqp://hunter:4711?x@redis', 'postgres://hunter:4711#x@postgres',
      'http://cart/login?token=hunter&at=web:4711', 'https://hunter:4711@api.stripe.com', 'https://api.stripe.com/hunter?x=https://hunter.example.com',
      'host=postgres password=hunter.example.com port=5432', 'host=postgres password=web', 'Server=postgres;Password=http://hunter;', 'Server=postgres;Password=web:4711',
    ]) {
      const got = named(value);
      expect([value, JSON.stringify(got).match(/hunter|4711|web/)]).toEqual([value, null]);
      expect([value, JSON.stringify(inFile(value)).match(/hunter|4711|web/)]).toEqual([value, null]);
    }
    expect(named('redis://:hunter2@redis:6379/0')).toEqual([service('redis', { scheme: 'redis', port: 6379 })]);
    expect(named('hunter:4711@tcp(postgres:5432)/db')).toEqual([service('postgres', { port: 5432 })]);
    expect(named('host=postgres password=hunter port=5432', 'DSN')).toEqual([service('postgres')]);
    expect(named('Server=postgres;Database=app;Password=hunter', 'DSN')).toEqual([service('postgres')]);
  });

  it('stays behind with any character in it, and in any place', () => {
    const seen: string[] = [];
    for (const c of '/?#;,|()&=[]{}<>\'"` \\@:%+$!*.~-_\t') {
      for (const word of [`hunter${c}4711`, `4711${c}hunter`, `${c}hunter:4711`, `web${c}:4711`, `web:4711${c}x`]) {
        for (const value of [`redis://:${word}@redis:6379`, `redis://${word}@redis:6379`, `postgres://hunter:${word}@postgres:5432/x`, `${word}@redis:6379`, `u:${word}@tcp(postgres:5432)/db`, `http://cart/?password=${word}`, `host=postgres password=${word}`]) {
          for (const got of [named(value), named(value, 'DSN'), named(value, 'DB_HOST'), inFile(value)]) {
            if (/hunter|4711/.test(JSON.stringify(got))) seen.push(`${value} gives ${JSON.stringify(got)}`);
          }
        }
      }
    }
    expect(seen).toEqual([]);
  });

  it('is not given away by saying that it is the name of a Service', () => {
    for (const setting of ['DB_PASSWORD', 'REDIS_PASS', 'API_KEY', 'AUTH_TOKEN', 'CLIENT_SECRET', 'db.pwd', 'CREDENTIALS']) {
      for (const value of ['postgres', 'postgres:5432', 'http://postgres', 'https://postgres.example.com']) expect([setting, value, named(value, setting)]).toEqual([setting, value, []]);
    }
    // These say where something is, and not what it is.
    for (const setting of ['TOKEN_URL', 'KEYCLOAK_SERVER', 'secretsHost']) expect([setting, named('http://postgres', setting)]).toEqual([setting, [service('postgres', { scheme: 'http' })]]);
  });
});

describe('the settings of a workload', () => {
  const maps = new Map<string, Record<string, string>>([
    ['settings', { CART_URL: 'http://cart', DEBUG: 'no' }],
    ['nginx', { 'nginx.conf': 'proxy_pass http://web;', 'other.conf': 'proxy_pass http://cart;' }],
  ]);
  const of = (spec: object) => settingsOf(spec, maps, 'shop').map(({ as, text, map, file }) => [as, text, map, file]);

  it('are in its containers, also in the ones that run first', () => {
    expect(of({
      initContainers: [{ name: 'wait', command: ['sh', '-c', 'until nc -z postgres:5432; do sleep 1; done'] }],
      containers: [{ name: 'app', env: [{ name: 'DB_HOST', value: 'postgres' }, { name: 'EMPTY' }, { name: 'NODE', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } }], args: ['serve', '--cart=http://cart', '--redis', 'redis:6379', '-v'] }],
    })).toEqual([
      ['', 'sh', undefined, false], ['-c', 'until nc -z postgres:5432; do sleep 1; done', undefined, false],
      ['DB_HOST', 'postgres', undefined, false], ['', 'serve', undefined, false], ['--cart', 'http://cart', undefined, false], ['--redis', 'redis:6379', undefined, false],
    ]);
  });

  it('are in the ConfigMaps it is made with', () => {
    expect(of({ containers: [{ name: 'app',
      env: [{ name: 'CART', valueFrom: { configMapKeyRef: { name: 'settings', key: 'CART_URL' } } }, { name: 'GONE', valueFrom: { configMapKeyRef: { name: 'nothing', key: 'x' } } }],
      envFrom: [{ configMapRef: { name: 'settings' }, prefix: 'APP_' }, { secretRef: { name: 'settings' } }],
    }] })).toEqual([['CART', 'http://cart', 'settings', false], ['APP_CART_URL', 'http://cart', 'settings', false], ['APP_DEBUG', 'no', 'settings', false]]);
    expect(of({ containers: [{ name: 'app' }], volumes: [{ name: 'a', configMap: { name: 'nginx', items: [{ key: 'nginx.conf', path: 'x' }] } }, { name: 'b', secret: { secretName: 'nginx' } }] }))
      .toEqual([['nginx.conf', 'proxy_pass http://web;', 'nginx', true]]);
    expect(of({ containers: [], volumes: [{ name: 'a', projected: { sources: [{ configMap: { name: 'nginx' } }, { secret: { name: 'nginx' } }] } }] })).toHaveLength(2);
  });

  it('are filled in with the ones before them, like Kubernetes does it', () => {
    const made = (env: object[], more = {}) => settingsOf({ containers: [{ name: 'app', env, ...more }] }, maps, 'shop').map(({ text }) => text);
    const [name, pass] = [{ name: 'NAME', value: 'cart' }, { name: 'PASS', valueFrom: { secretKeyRef: { name: 's', key: 'p' } } }];
    expect(made([name, { name: 'URL', value: 'http://$(NAME):80/$(NAME)' }, { name: 'AGAIN', value: '$(URL)?x' }]).slice(1)).toEqual(['http://cart:80/cart', 'http://cart:80/cart?x']);
    // Only the ones before it, and what nobody can know is never taken for a name.
    expect(made([{ name: 'URL', value: 'http://$(NAME)' }, name])[0]).toBe('http://_');
    expect(placesIn('http://_', here, 'URL')).toEqual([]);
    expect(made([{ name: 'URL', value: '$$(NAME) $(NAME $(date) $x' }])).toEqual(['$(NAME) $(NAME _ $x']);
    // Out of a ConfigMap they come as they are, and others can be made out of those.
    expect(made([{ name: 'URL', value: '$(APP_CART_URL)/x' }], { envFrom: [{ configMapRef: { name: 'settings' }, prefix: 'APP_' }] })[0]).toBe('http://cart/x');
    expect(made([{ name: 'C', valueFrom: { configMapKeyRef: { name: 'settings', key: 'CART_URL' } } }, { name: 'URL', value: '$(C)/x' }])[1]).toBe('http://cart/x');
    expect(made([{ name: 'NS', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }, { name: 'URL', value: 'cart.$(NS).svc' }])).toEqual(['cart.shop.svc']);
    expect(made([name], { command: ['run', '--to=$(NAME)'], args: ['--from', '$(NAME):80'] })).toEqual(['cart', 'run', 'cart', 'cart:80']);
    // A password stays where it is, also when the address is made out of it.
    const db = made([{ name: 'DB_PASSWORD', value: 'hunter2' }, pass, { name: 'DB_HOST', value: 'postgres' }, { name: 'DB_URL', value: 'postgres://$(PASS):$(DB_PASSWORD)@$(DB_HOST):5432/app' }])[2]!;
    expect(db).toBe('postgres://_:_@postgres:5432/app');
    expect(placesIn(db, here, 'DB_URL')).toEqual([service('postgres', { scheme: 'postgres', port: 5432 })]);
  });

  it('come out of the container itself before they come out of a ConfigMap', () => {
    const made = (env: object[]) => settingsOf({ containers: [{ name: 'app', env, envFrom: [{ configMapRef: { name: 'settings' } }] }] }, maps, 'shop').filter(({ as }) => as === 'CART_URL' || as === 'TO');
    expect(made([{ name: 'CART_URL', value: 'http://redis' }, { name: 'TO', value: '$(CART_URL)/x' }])).toEqual([{ as: 'CART_URL', text: 'http://redis', file: false }, { as: 'TO', text: 'http://redis/x', file: false }]);
    // Nobody picked what comes along with all of it.
    expect(made([])).toEqual([{ as: 'CART_URL', text: 'http://cart', map: 'settings', whole: true, file: false }]);
  });

  it('have no more than so much in one of them', () => {
    const long = 'x'.repeat(3000), env = [{ name: 'A', value: long }, { name: 'B', value: '$(A) $(A) cart' }];
    expect(settingsOf({ containers: [{ name: 'app', env }] }, maps, 'shop')[1]!.text).toBe(`${long} _ cart`);
  });

  it('do not grow without an end when each one has the one before it twice', () => {
    const env = Array.from({ length: 60 }, (_, i) => ({ name: `V${i}`, value: i === 0 ? 'http://cart ' : `$(V${i - 1})$(V${i - 1})` }));
    const all = settingsOf({ containers: [{ name: 'app', env }] }, maps, 'shop');
    expect(all).toHaveLength(60);
    expect(all.reduce((sum, { text }) => sum + text.length, 0)).toBeLessThan(300_000);
  });

  it('are none in something that is not made like that', () => {
    for (const spec of [{}, { containers: 'x' }, { containers: [null, 1, { env: {}, args: 3 }] }, { containers: [{ env: [null, { name: 1, value: 2 }], args: [1, null] }], volumes: [null, { configMap: 'x' }] }]) {
      expect([spec, of(spec)]).toEqual([spec, []]);
    }
  });
});
