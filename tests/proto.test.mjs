import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { diffProto } from '../lib/diff/proto.mjs';
import { rollup } from '../lib/diff/index.mjs';
import { extractProto, parseProto } from '../lib/extract/proto.mjs';

const FIXTURE = readFileSync(new URL('./fixtures/org/billing-svc/proto/invoice.proto', import.meta.url), 'utf8');
const GET = 'rpc:InvoiceService.GetInvoice';
const strip = ({ detail, ...rest }) => rest;

const withReplace = (from, to, text = FIXTURE) => {
  assert.ok(text.includes(from), `fixture lacks ${from}`);
  return text.replace(from, to);
};
const diff = (mutated, base = FIXTURE) => diffProto(parseProto(base), parseProto(mutated));

test('parses fixture', () => {
  const p = parseProto(FIXTURE);
  assert.equal(p.package, 'acme.billing');
  assert.deepEqual(p.services.InvoiceService.rpcs, [{ name: 'GetInvoice', input: 'GetInvoiceRequest', output: 'Invoice' }]);
  assert.deepEqual(Object.keys(p.messages), ['GetInvoiceRequest', 'Invoice', 'LineItem']);
  assert.deepEqual(p.messages.Invoice.fields[0], { name: 'id', number: 1, type: 'string', label: null });
  assert.deepEqual(p.messages.Invoice.fields[5], { name: 'lines', number: 6, type: 'LineItem', label: 'repeated' });
  assert.deepEqual(p.enums.Status, [
    { name: 'STATUS_UNSPECIFIED', number: 0 },
    { name: 'OPEN', number: 1 },
    { name: 'PAID', number: 2 },
    { name: 'VOID', number: 3 },
  ]);
  assert.equal(p.messages.Invoice.fields[4].type, 'Status');
});

test('CRLF parse equals LF', () => {
  assert.deepEqual(parseProto(FIXTURE.replace(/\n/g, '\r\n')), parseProto(FIXTURE));
});

test('extracts rpc and message elements with transitive elementSchemas', () => {
  const { elements, elementSchemas } = extractProto(parseProto(FIXTURE));
  assert.deepEqual(elements, [GET, 'message:GetInvoiceRequest', 'message:Invoice', 'message:LineItem']);
  assert.deepEqual(elementSchemas[GET], ['GetInvoiceRequest', 'Invoice', 'LineItem']);
});

test('parser handles nesting, oneof, maps, proto2 labels, groups, options and comments', () => {
  const p = parseProto(`
    // leading
    syntax = "proto2";
    package a.b;
    import public "x.proto";
    option (my.opt) = { key: "v", n: 1 };
    /* block
       comment */
    message Outer {
      option deprecated = true;
      required string name = 1 [default = "x", (o) = { a: 1 }];
      optional .a.b.Outer.Inner inner = 2;
      map<string, a.b.Outer.Inner> by_key = 3;
      oneof choice { string s = 4; int32 n = 5; }
      extensions 100 to 199;
      reserved 9 to 11;
      message Inner { optional int32 v = 1; enum Kind { A = 0; B = 1 [deprecated = true]; } optional Kind kind = 2; }
      optional group Result = 6 { optional string url = 1; }
    }
    extend Outer { optional int32 ext = 100; }
    service S {
      option (svc) = "x";
      rpc A(a.b.Outer) returns (stream Outer) { option idempotency_level = IDEMPOTENT; }
      rpc B(stream Outer) returns (Outer);
    }
  `);
  assert.equal(p.package, 'a.b');
  assert.deepEqual(Object.keys(p.messages), ['Outer', 'Outer.Inner', 'Outer.Result']);
  assert.deepEqual(p.messages.Outer.fields.map((f) => [f.name, f.number, f.type, f.label]), [
    ['name', 1, 'string', 'required'],
    ['inner', 2, 'Outer.Inner', 'optional'],
    ['by_key', 3, 'map<string,Outer.Inner>', null],
    ['s', 4, 'string', null],
    ['n', 5, 'int32', null],
    ['result', 6, 'Outer.Result', 'optional'],
  ]);
  assert.deepEqual(p.enums, { 'Outer.Inner.Kind': [{ name: 'A', number: 0 }, { name: 'B', number: 1 }] });
  assert.equal(p.messages['Outer.Inner'].fields[1].type, 'Outer.Inner.Kind');
  assert.deepEqual(p.services.S.rpcs, [
    { name: 'A', input: 'Outer', output: 'Outer', outputStream: true },
    { name: 'B', input: 'Outer', output: 'Outer', inputStream: true },
  ]);
  const { elementSchemas } = extractProto(p);
  assert.deepEqual(elementSchemas['rpc:S.A'], ['Outer', 'Outer.Inner', 'Outer.Result']);
});

test('a field whose type is named like a keyword still parses', () => {
  const p = parseProto('message M { message message = 1; optional enum enum = 2; }');
  assert.deepEqual(p.messages.M.fields.map((f) => f.name), ['message', 'enum']);
});

test('invalid input throws with a line number', () => {
  assert.throws(() => parseProto('message A {\n  string x = 1;\n'), /line 1.*unterminated message A/);
  assert.throws(() => parseProto('message A {\n  string x 1;\n}'), /line 2/);
  assert.throws(() => parseProto('package a;\n/* never closed'), /line 2.*unterminated block comment/);
  assert.throws(() => parseProto('service S {\n  rpc A(X) returns Y;\n}'), /line 2/);
  assert.throws(() => parseProto('bogus Thing {}'), /line 1.*unexpected 'bogus'/);
  assert.throws(() => parseProto('message A { string x = 0; }'), /invalid field number/);
});

const RULE_CASES = [
  {
    name: 'removed-rpc',
    mutate: () => withReplace('  rpc GetInvoice(GetInvoiceRequest) returns (Invoice);\n', ''),
    expect: [{ rule: 'removed-rpc', change: 'breaking', element: GET, affects: [GET] }],
  },
  {
    name: 'added-rpc',
    mutate: () => withReplace('returns (Invoice);\n', 'returns (Invoice);\n  rpc ListInvoices(GetInvoiceRequest) returns (Invoice);\n'),
    expect: [{ rule: 'added-rpc', change: 'additive', element: 'rpc:InvoiceService.ListInvoices', affects: ['rpc:InvoiceService.ListInvoices'] }],
  },
  {
    name: 'removed-field',
    mutate: () => withReplace('  string currency = 4;\n', ''),
    expect: [{ rule: 'removed-field', change: 'breaking', element: 'message:Invoice.currency', affects: [GET] }],
  },
  {
    name: 'field-renumbered',
    mutate: () => withReplace('string currency = 4;', 'string currency = 9;'),
    expect: [{ rule: 'field-renumbered', change: 'breaking', element: 'message:Invoice.currency', affects: [GET] }],
  },
  {
    name: 'type-changed',
    mutate: () => withReplace('int64 amount_cents = 3;', 'string amount_cents = 3;'),
    expect: [{ rule: 'type-changed', change: 'breaking', element: 'message:Invoice.amount_cents', affects: [GET] }],
  },
  {
    name: 'renamed-field-source-breaking',
    mutate: () => withReplace('string currency = 4;', 'string currency_code = 4;'),
    expect: [{ rule: 'renamed-field-source-breaking', change: 'breaking', element: 'message:Invoice.currency', affects: [GET] }],
  },
  {
    name: 'added-field',
    mutate: () => withReplace('string currency = 4;', 'string currency = 4;\n  string note = 10;'),
    expect: [{ rule: 'added-field', change: 'additive', element: 'message:Invoice.note', affects: [GET] }],
  },
  {
    name: 'removed-message',
    mutate: () => withReplace('message LineItem {\n  string sku = 1;\n  int32 quantity = 2;\n}\n', ''),
    expect: [{ rule: 'removed-message', change: 'breaking', element: 'message:LineItem', affects: [GET] }],
  },
  {
    name: 'rpc input message changed',
    mutate: () => withReplace('rpc GetInvoice(GetInvoiceRequest)', 'rpc GetInvoice(LineItem)'),
    expect: [{ rule: 'type-changed', change: 'breaking', element: GET, affects: [GET] }],
  },
  {
    name: 'stream added to rpc',
    mutate: () => withReplace('returns (Invoice)', 'returns (stream Invoice)'),
    expect: [{ rule: 'type-changed', change: 'breaking', element: GET, affects: [GET] }],
  },
  {
    name: 'enum value removed',
    mutate: () => withReplace('  VOID = 3;\n', ''),
    expect: [{ rule: 'removed-field', change: 'breaking', element: 'enum:Status.VOID', affects: [GET] }],
  },
  {
    name: 'enum value added',
    mutate: () => withReplace('  VOID = 3;\n', '  VOID = 3;\n  REFUNDED = 4;\n'),
    expect: [{ rule: 'added-field', change: 'additive', element: 'enum:Status.REFUNDED', affects: [GET] }],
  },
  {
    name: 'repeated to singular',
    mutate: () => withReplace('repeated LineItem lines = 6;', 'LineItem lines = 6;'),
    expect: [{ rule: 'type-changed', change: 'breaking', element: 'message:Invoice.lines', affects: [GET] }],
  },
];

for (const c of RULE_CASES) {
  test(`diff rules: ${c.name}`, () => {
    const changes = diff(c.mutate());
    assert.deepEqual(changes.map(strip), c.expect);
    for (const ch of changes) assert.equal(typeof ch.detail, 'string');
  });
}

test('renamed field detail mentions wire-compatible', () => {
  const [change] = diff(withReplace('string currency = 4;', 'string currency_code = 4;'));
  assert.match(change.detail, /wire-compatible/);
  assert.match(change.detail, /breaks generated code/);
});

test('identical files, comment edits and package qualification produce no changes', () => {
  assert.deepEqual(diff(FIXTURE), []);
  assert.deepEqual(diff(`// extra\n${FIXTURE}`), []);
  assert.deepEqual(diff(withReplace('returns (Invoice)', 'returns (acme.billing.Invoice)')), []);
  assert.deepEqual(diff(withReplace('Status status = 5;', '.acme.billing.Status status = 5;')), []);
});

test('affects is empty for a message no rpc reaches, and transitive for nested use', () => {
  const orphan = `${FIXTURE}\nmessage Audit { string who = 1; }\n`;
  assert.deepEqual(diff(withReplace('string who = 1;', 'string whom = 1;', orphan), orphan).map(strip), [
    { rule: 'renamed-field-source-breaking', change: 'breaking', element: 'message:Audit.who', affects: [] },
  ]);
  const changes = diff(withReplace('string sku = 1;', 'string sku = 1;\n  string name = 3;'));
  assert.deepEqual(changes.map(strip), [{ rule: 'added-field', change: 'additive', element: 'message:LineItem.name', affects: [GET] }]);
});

test('rollup of proto changes', () => {
  assert.equal(rollup(diff(withReplace('string currency = 4;', 'string currency = 4;\n  string note = 10;'))), 'additive');
  assert.equal(rollup(diff(withReplace('  VOID = 3;\n', ''))), 'breaking');
  assert.equal(rollup(diff(FIXTURE)), 'neutral');
});

test('swapped field numbers report each renumber', () => {
  const base = 'message M { string a = 1; string b = 2; }';
  const changes = diffProto(parseProto(base), parseProto('message M { string a = 2; string b = 1; }'));
  assert.deepEqual(changes.map((c) => [c.rule, c.element]), [
    ['field-renumbered', 'message:M.a'],
    ['field-renumbered', 'message:M.b'],
  ]);
});

test('equivalent type spellings compare equal (scope-relative and package-relative)', () => {
  const nested = (ref) => `package p; message I { string x = 1; } message O { message I { string y = 1; } ${ref} i = 1; }`;
  assert.deepEqual(diffProto(parseProto(nested('I')), parseProto(nested('O.I'))), []);
  assert.deepEqual(diffProto(parseProto(nested('I')), parseProto(nested('p.O.I'))), []);
  assert.equal(parseProto(nested('I')).messages.O.fields[0].type, 'O.I');
  assert.equal(parseProto(nested('.p.I')).messages.O.fields[0].type, 'I');

  const rpc = (ref) => `package a.b; message X { string v = 1; } service S { rpc R(${ref}) returns (X); }`;
  assert.deepEqual(diffProto(parseProto(rpc('X')), parseProto(rpc('b.X'))), []);
  assert.deepEqual(diffProto(parseProto(rpc('X')), parseProto(rpc('a.b.X'))), []);
  assert.equal(parseProto(rpc('b.X')).services.S.rpcs[0].input, 'X');
  assert.equal(diffProto(parseProto(rpc('X')), parseProto(rpc('X').replace('R(X)', 'R(Y)').replace('message X', 'message Y { string v = 1; } message X'))).length, 1);
});

test('enum value renumbered is breaking', () => {
  const enumOf = (n) => `message M { E e = 1; } enum E { A = 0; B = ${n}; }`;
  const changes = diffProto(parseProto(enumOf(1)), parseProto(enumOf(2)));
  assert.deepEqual(changes.map(strip), [{ rule: 'field-renumbered', change: 'breaking', element: 'enum:E.B', affects: [] }]);
  assert.match(changes[0].detail, /1 to 2/);
});

test('package change is breaking and affects every rpc', () => {
  const changes = diff(withReplace('package acme.billing;', 'package acme.invoicing;'));
  assert.deepEqual(changes.map(strip), [{ rule: 'package-changed', change: 'breaking', element: 'package', affects: [GET] }]);
  const added = diffProto(parseProto('message M { string a = 1; }'), parseProto('package p; message M { string a = 1; }'));
  assert.deepEqual(added.map((c) => [c.rule, c.element]), [['package-changed', 'package']]);
});

test('names colliding with Object.prototype do not crash the diff', () => {
  const src = (extra) => `message constructor { string toString = 1; ${extra} } enum hasOwnProperty { valueOf = 0; } service __proto__ { rpc toString(constructor) returns (constructor); }`;
  assert.deepEqual(diffProto(parseProto(src('')), parseProto(src(''))), []);
  const changes = diffProto(parseProto(src('')), parseProto(src('string isPrototypeOf = 2;')));
  assert.deepEqual(changes.map(strip), [
    { rule: 'added-field', change: 'additive', element: 'message:constructor.isPrototypeOf', affects: ['rpc:__proto__.toString'] },
  ]);
  const gone = diffProto(parseProto(src('')), parseProto('message other { string a = 1; }'));
  assert.ok(gone.some((c) => c.rule === 'removed-message' && c.element === 'message:constructor'));
  assert.ok(gone.some((c) => c.rule === 'removed-field' && c.element === 'enum:hasOwnProperty.valueOf'));
});
