import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseYaml, YamlUnsupportedError } from '../lib/yaml.mjs';

const OPENAPI = `openapi: 3.0.3
info:
  title: Orders API   # trailing comment
  version: 1.2.0
servers:
  - url: https://api.acme.test/v1
paths:
  /orders/{id}:
    get:
      operationId: getOrder
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
        - name: expand
          in: query
          schema: {type: string}
      responses:
        '200':
          description: The order
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
        404:
          description: Not found
components:
  schemas:
    Order:
      type: object
      required: [id, total]
      properties:
        id: {type: string}
        total:
          type: number
          example: 12.5
`;

const OPENAPI_EXPECTED = {
  openapi: '3.0.3',
  info: { title: 'Orders API', version: '1.2.0' },
  servers: [{ url: 'https://api.acme.test/v1' }],
  paths: {
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'expand', in: 'query', schema: { type: 'string' } },
        ],
        responses: {
          200: {
            description: 'The order',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          404: { description: 'Not found' },
        },
      },
    },
  },
  components: {
    schemas: {
      Order: {
        type: 'object',
        required: ['id', 'total'],
        properties: { id: { type: 'string' }, total: { type: 'number', example: 12.5 } },
      },
    },
  },
};

function unsupported(text, construct, line) {
  assert.throws(
    () => parseYaml(text),
    (err) => {
      assert.ok(err instanceof YamlUnsupportedError, String(err));
      assert.equal(err.construct, construct);
      if (line !== undefined) assert.equal(err.line, line);
      return true;
    },
  );
}

test('parses openapi-shaped doc', () => {
  assert.deepEqual(parseYaml(OPENAPI), OPENAPI_EXPECTED);
});

test('CRLF equals LF', () => {
  assert.deepEqual(parseYaml(OPENAPI.replace(/\n/g, '\r\n')), parseYaml(OPENAPI));
});

test('quoted keys like "/orders/{id}"', () => {
  const v = parseYaml(`paths:\n  "/orders/{id}":\n    a: 1\n  '/pets':\n    b: 2\n  "k: colon": 3\n`);
  assert.deepEqual(v, { paths: { '/orders/{id}': { a: 1 }, '/pets': { b: 2 }, 'k: colon': 3 } });
});

test('keys stay strings', () => {
  const v = parseYaml('200: ok\ntrue: x\n1.5: y\n');
  assert.deepEqual(Object.keys(v).sort(), ['1.5', '200', 'true']);
  assert.equal(v['200'], 'ok');
});

test('block scalar keeps newlines', () => {
  assert.deepEqual(parseYaml('a: |\n  line1\n  line2\nb: 1\n'), { a: 'line1\nline2\n', b: 1 });
});

test('block scalar chomping and folding', () => {
  assert.equal(parseYaml('a: |-\n  x\n  y\n').a, 'x\ny');
  assert.equal(parseYaml('a: |+\n  x\n\n\nb: 1\n').a, 'x\n\n\n');
  assert.equal(parseYaml('a: >\n  one\n  two\n\n  three\n').a, 'one two\nthree\n');
  assert.equal(parseYaml('a: >-\n  one\n  two\n').a, 'one two');
  assert.equal(parseYaml('a: |\n  keep\n    indented\n  back\n').a, 'keep\n  indented\nback\n');
  assert.equal(parseYaml('a: |\n\n  lead\nb: 1\n').a, '\nlead\n');
  assert.equal(parseYaml('a: |2\n    x\n').a, '  x\n');
});

test('block scalar inside sequence item and nested map', () => {
  const v = parseYaml('- |\n  one\n  two\n- name: n\n  description: |\n    d1\n    d2\n  after: 1\n');
  assert.deepEqual(v, ['one\ntwo\n', { name: 'n', description: 'd1\nd2\n', after: 1 }]);
});

test('anchors throw YamlUnsupportedError with line', () => {
  unsupported('a: &x 1\n', 'anchor', 1);
  unsupported('a: 1\nb: &x\n  c: 2\n', 'anchor', 2);
  unsupported('- &x a\n', 'anchor', 1);
});

test('aliases, tags, merge keys, complex keys throw', () => {
  unsupported('a: 1\nb: *x\n', 'alias', 2);
  unsupported('a: !!str 1\n', 'tag', 1);
  unsupported('a: 1\nb:\n  <<: {c: 1}\n', 'merge key', 3);
  unsupported('? a\n: b\n', 'complex key', 1);
  unsupported('a: [&x 1]\n', 'anchor', 1);
});

test('multi-document throws, leading marker and trailing end marker allowed', () => {
  unsupported('a: 1\n---\nb: 2\n', 'multi-document', 2);
  unsupported('---\na: 1\n---\nb: 2\n', 'multi-document', 3);
  unsupported('a: 1\n...\nb: 2\n', 'multi-document', 3);
  assert.deepEqual(parseYaml('# c\n---\na: 1\n'), { a: 1 });
  assert.deepEqual(parseYaml('---\na: 1\n...\n'), { a: 1 });
  assert.deepEqual(parseYaml('--- # hi\n- x\n'), ['x']);
});

test('flow mappings spanning lines throw, flow sequences may span lines', () => {
  unsupported('a: {b: 1,\n  c: 2}\n', 'flow mapping spanning lines', 1);
  assert.deepEqual(parseYaml('a: [x,\n  y, # note\n  "z"]\nb: 1\n'), { a: ['x', 'y', 'z'], b: 1 });
});

test('flow collections', () => {
  const v = parseYaml(
    'a: [1, two, "3", \'four\', true, null, ~, 1.5]\nb: {x: 1, "y z": [a, b], w: {n: null}}\nc: []\nd: {}\ne: [http://x.test/a, "a, b"]\n',
  );
  assert.deepEqual(v, {
    a: [1, 'two', '3', 'four', true, null, null, 1.5],
    b: { x: 1, 'y z': ['a', 'b'], w: { n: null } },
    c: [],
    d: {},
    e: ['http://x.test/a', 'a, b'],
  });
});

test('scalar typing follows YAML 1.2 core schema', () => {
  const v = parseYaml(
    'a: yes\nb: no\nc: on\nd: off\ne: true\nf: False\ng: null\nh: ~\ni: 42\nj: -7\nk: 3.14\nl: 1e3\nm: 0x1F\nn: 0o17\no: 3.0.0\np: 2024-01-01\nq:\nr: "42"\ns: \'true\'\nt: 12345678901234567890\nu: .inf\n',
  );
  assert.deepEqual(v, {
    a: 'yes', b: 'no', c: 'on', d: 'off', e: true, f: false, g: null, h: null,
    i: 42, j: -7, k: 3.14, l: 1000, m: 31, n: 15, o: '3.0.0', p: '2024-01-01', q: null,
    r: '42', s: 'true', t: '12345678901234567890', u: Infinity,
  });
});

test('quoted scalars: escapes and doubled quotes', () => {
  const v = parseYaml(
    'a: "tab\\there \\"q\\" \\\\ \\u00e9 \\x41 \\n!"\nb: \'it\'\'s\'\nc: "# not a comment"\nd: \'a: b\'\n',
  );
  assert.deepEqual(v, { a: 'tab\there "q" \\ \u00e9 A \n!', b: "it's", c: '# not a comment', d: 'a: b' });
});

test('multi-line plain and quoted scalars fold', () => {
  const v = parseYaml(
    'a: first line\n  second line\n\n  after blank\nb: "quoted one\n  two\\\n  three\n\n  four"\nc: \'x\n  y\'\nd: z\n',
  );
  assert.deepEqual(v, {
    a: 'first line second line\nafter blank',
    b: 'quoted one twothree\nfour',
    c: 'x y',
    d: 'z',
  });
});

test('plain value on following line', () => {
  assert.deepEqual(parseYaml('description:\n  Long text\n  continues\nnext: 1\n'), {
    description: 'Long text continues',
    next: 1,
  });
});

test('comments and blank lines', () => {
  const v = parseYaml('# top\n\na: 1 # one\n# mid\n\nb:\n  # inside\n  c: 2\n  d: http://x.test/#frag\n');
  assert.deepEqual(v, { a: 1, b: { c: 2, d: 'http://x.test/#frag' } });
});

test('sequences: nested, of maps, same-indent under key, empty items', () => {
  const v = parseYaml(
    'a:\n- 1\n- 2\nb:\n  - - x\n    - y\n  - - z\nc:\n  - name: id\n    type: string\n  -\n    name: other\n  - null\n  -\nd: 1\n',
  );
  assert.deepEqual(v, {
    a: [1, 2],
    b: [['x', 'y'], ['z']],
    c: [{ name: 'id', type: 'string' }, { name: 'other' }, null, null],
    d: 1,
  });
});

test('top-level scalar, sequence, and empty documents', () => {
  assert.equal(parseYaml('hello world\n'), 'hello world');
  assert.deepEqual(parseYaml('- a\n- b\n'), ['a', 'b']);
  assert.equal(parseYaml(''), null);
  assert.equal(parseYaml('# only comment\n'), null);
  assert.equal(parseYaml('\uFEFFa: 1\n').a, 1);
});

test('empty map values', () => {
  assert.deepEqual(parseYaml('a:\nb:\n  c:\nd: 1\n'), { a: null, b: { c: null }, d: 1 });
});

test('prototype-named keys are ordinary data', () => {
  const v = parseYaml('__proto__:\n  x: 1\nconstructor: 2\n');
  assert.deepEqual(Object.keys(v), ['__proto__', 'constructor']);
  assert.equal(Object.getPrototypeOf(v), Object.prototype);
  assert.equal(v.constructor, 2);
  assert.equal({}.x, undefined);
});

test('malformed input throws YamlUnsupportedError instead of guessing', () => {
  unsupported('a: 1\n a: 2\n', 'syntax');
  unsupported('a: 1\na: 2\n', 'duplicate key', 2);
  unsupported('a:\n\tb: 1\n', 'tab indentation', 2);
  unsupported('a:\n  b: 1\n c: 2\n', 'indentation', 3);
  unsupported('a: "unterminated\n', 'syntax');
  unsupported('a: [1, 2\n', 'syntax');
  unsupported('a: "x" y\n', 'syntax', 1);
  unsupported('a: b: c\n', 'syntax', 1);
  unsupported('%YAML 1.2\n---\na: 1\n', 'directive', 1);
  unsupported('a: 1\n- b\n', 'indentation', 2);
});

test('error message names the line', () => {
  assert.throws(() => parseYaml('a: &x 1'), /line 1/);
});

test('single-quoted scalars keep backslashes literally', () => {
  assert.deepEqual(parseYaml(String.raw`p: '^\d+$'`), { p: String.raw`^\d+$` });
});

test('keep-chomped block scalar as the last node does not gain a newline', () => {
  assert.equal(parseYaml('a: |+\n  x\n').a, 'x\n');
  assert.equal(parseYaml('a: |+\n  x\n\n').a, 'x\n\n');
  assert.equal(parseYaml('a: |+\n  x').a, 'x\n');
  assert.equal(parseYaml('a: >+\n  x\n  y\n').a, 'x y\n');
  assert.equal(parseYaml('a: >+\n  x\n\n').a, 'x\n\n');
  assert.equal(parseYaml('a: |+\n  x\n\nb: 1\n').a, 'x\n\n');
});

test('out-of-range unicode escape throws YamlUnsupportedError', () => {
  unsupported(String.raw`a: "\UFFFFFFFF"`, 'syntax', 1);
  assert.equal(parseYaml(String.raw`a: "\U0001F600"`).a, '\u{1F600}');
});
