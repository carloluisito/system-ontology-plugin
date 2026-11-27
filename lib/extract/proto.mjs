import { stripBom } from '../json.mjs';

const IDENT_START = /[A-Za-z_.]/;
const IDENT_PART = /[A-Za-z0-9_.]/;
const LABELS = new Set(['optional', 'repeated', 'required']);
const BLOCK_OPENERS = new Set(['message', 'enum', 'oneof']);
const BLOCK_KEYWORDS = new Set(['message', 'enum', 'option', 'reserved', 'extensions', 'extend', 'oneof']);

function fail(line, message) {
  throw new Error(`proto: line ${line}: ${message}`);
}

const define = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });

function tokenize(text) {
  const src = stripBom(text).replace(/\r\n?/g, '\n');
  const tokens = [];
  let line = 1;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) fail(line, 'unterminated block comment');
      for (const ch of src.slice(i, end)) if (ch === '\n') line++;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\n') fail(line, 'unterminated string');
        j += src[j] === '\\' ? 2 : 1;
      }
      if (j >= src.length) fail(line, 'unterminated string');
      tokens.push({ kind: 'str', value: src.slice(i + 1, j), line });
      i = j + 1;
      continue;
    }
    if (IDENT_START.test(c) || /[0-9+-]/.test(c)) {
      let j = i + 1;
      while (j < src.length && (IDENT_PART.test(src[j]) || (/[+-]/.test(src[j]) && /[eE]/.test(src[j - 1])))) j++;
      tokens.push({ kind: IDENT_START.test(c) ? 'ident' : 'num', value: src.slice(i, j), line });
      i = j;
      continue;
    }
    // Everything else is a single-character punctuation token; the parser rejects what it does not expect.
    tokens.push({ kind: 'punct', value: c, line });
    i++;
  }
  return tokens;
}

/**
 * Parses `.proto` text (proto2 or proto3). Nested messages and enums are keyed `Outer.Inner`,
 * oneof members are flattened into their message, and message/enum type names are canonicalised to
 * their full name within the file (scope-relative lookup like protoc, own package prefix and any
 * leading `.` dropped), so `Invoice`, `acme.billing.Invoice` and `Outer.Inner` / `Inner` inside
 * `Outer` compare equal. Unresolved names (scalars, imported types) are kept as written.
 * Map fields keep their type as `map<K,V>`. Rpcs carry `inputStream` / `outputStream: true` only
 * when that argument is a stream. Imports, options, `reserved`, `extensions` and `extend` blocks are
 * ignored. Throws an Error naming the line when the text is not valid.
 *
 * @param {string} text
 * @returns {{package: string|null, messages: Object<string, {fields: {name: string, number: number, type: string, label: 'optional'|'repeated'|'required'|null}[]}>, enums: Object<string, {name: string, number: number}[]>, services: Object<string, {rpcs: {name: string, input: string, output: string, inputStream?: true, outputStream?: true}[]}>}}
 */
export function parseProto(text) {
  const tokens = tokenize(text);
  const lastLine = tokens.length ? tokens[tokens.length - 1].line : 1;
  const out = { package: null, messages: {}, enums: {}, services: {} };
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset];
  const next = () => {
    const t = tokens[pos++];
    if (!t) fail(lastLine, 'unexpected end of input');
    return t;
  };
  const isPunct = (t, v) => t !== undefined && t.kind === 'punct' && t.value === v;
  const isIdent = (t, v) => t !== undefined && t.kind === 'ident' && t.value === v;
  const expectPunct = (v) => {
    const t = next();
    if (!isPunct(t, v)) fail(t.line, `expected '${v}' but found '${t.value}'`);
    return t;
  };
  const expectKind = (kind, what) => {
    const t = next();
    if (t.kind !== kind) fail(t.line, `expected ${what} but found '${t.value}'`);
    return t;
  };

  const skipBalanced = (open, close) => {
    const start = expectPunct(open);
    let depth = 1;
    while (depth > 0) {
      const t = tokens[pos++];
      if (!t) fail(start.line, `unterminated '${open}'`);
      if (isPunct(t, open)) depth++;
      else if (isPunct(t, close)) depth--;
    }
  };

  const skipStatement = () => {
    for (;;) {
      const t = peek();
      if (!t) fail(lastLine, "missing ';'");
      if (isPunct(t, ';')) { pos++; return; }
      if (isPunct(t, '{')) skipBalanced('{', '}');
      else pos++;
    }
  };

  const readType = () => {
    const t = expectKind('ident', 'a type name');
    if (t.value !== 'map' || !isPunct(peek(), '<')) return t.value;
    pos++;
    const key = expectKind('ident', 'a map key type').value;
    expectPunct(',');
    const value = expectKind('ident', 'a map value type').value;
    expectPunct('>');
    return `map<${key},${value}>`;
  };

  const readFieldTail = (label, type) => {
    const name = expectKind('ident', 'a field name');
    expectPunct('=');
    const num = expectKind('num', 'a field number');
    const number = Number(num.value);
    if (!Number.isInteger(number) || number <= 0) fail(num.line, `invalid field number '${num.value}'`);
    if (isPunct(peek(), '[')) skipBalanced('[', ']');
    return { name: name.value, number, type, label };
  };

  const parseEnum = (scope) => {
    const name = expectKind('ident', 'an enum name');
    const full = scope ? `${scope}.${name.value}` : name.value;
    expectPunct('{');
    const values = [];
    for (;;) {
      const t = next();
      if (isPunct(t, '}')) break;
      if (isPunct(t, ';')) continue;
      if (t.kind !== 'ident') fail(t.line, `unexpected '${t.value}' in enum ${full}`);
      if (t.value === 'option' || t.value === 'reserved') { skipStatement(); continue; }
      expectPunct('=');
      const num = expectKind('num', 'an enum value number');
      const number = Number(num.value);
      if (!Number.isInteger(number)) fail(num.line, `invalid enum value '${num.value}'`);
      if (isPunct(peek(), '[')) skipBalanced('[', ']');
      expectPunct(';');
      values.push({ name: t.value, number });
    }
    define(out.enums, full, values);
  };

  const parseMessage = (scope) => {
    const name = expectKind('ident', 'a message name');
    parseMessageBody(scope ? `${scope}.${name.value}` : name.value);
  };

  const parseMessageBody = (full) => {
    const open = expectPunct('{');
    const message = { fields: [] };
    define(out.messages, full, message);
    for (;;) {
      const t = peek();
      if (!t) fail(open.line, `unterminated message ${full}`);
      if (isPunct(t, '}')) { pos++; return; }
      if (isPunct(t, ';')) { pos++; continue; }
      if (t.kind !== 'ident') fail(t.line, `unexpected '${t.value}' in message ${full}`);
      // A block keyword can also be a type name (`message message = 1;`), so blocks are told apart by their '{'.
      const opensBlock = peek(1)?.kind === 'ident' && isPunct(peek(2), '{');
      const keyword = BLOCK_KEYWORDS.has(t.value) && !isPunct(peek(1), '=') && !isPunct(peek(1), '<') && (opensBlock || !BLOCK_OPENERS.has(t.value)) ? t.value : null;
      if (keyword === 'message') { pos++; parseMessage(full); continue; }
      if (keyword === 'enum') { pos++; parseEnum(full); continue; }
      if (keyword === 'option' || keyword === 'reserved' || keyword === 'extensions') { pos++; skipStatement(); continue; }
      if (keyword === 'extend') {
        pos++;
        expectKind('ident', 'an extendee type');
        skipBalanced('{', '}');
        continue;
      }
      if (keyword === 'oneof') {
        pos++;
        expectKind('ident', 'a oneof name');
        const oneofOpen = expectPunct('{');
        for (;;) {
          const m = peek();
          if (!m) fail(oneofOpen.line, 'unterminated oneof');
          if (isPunct(m, '}')) { pos++; break; }
          if (isIdent(m, 'option')) { pos++; skipStatement(); continue; }
          message.fields.push(readFieldTail(null, readType()));
          expectPunct(';');
        }
        continue;
      }
      let label = null;
      if (LABELS.has(t.value) && peek(1)?.kind === 'ident') {
        label = t.value;
        pos++;
      }
      if (isIdent(peek(), 'group') && peek(1)?.kind === 'ident' && isPunct(peek(2), '=')) {
        pos++;
        const groupName = peek().value;
        const field = readFieldTail(label, groupName);
        field.name = groupName.toLowerCase();
        message.fields.push(field);
        parseMessageBody(`${full}.${groupName}`);
        continue;
      }
      message.fields.push(readFieldTail(label, readType()));
      expectPunct(';');
    }
  };

  const parseService = () => {
    const name = expectKind('ident', 'a service name');
    expectPunct('{');
    const rpcs = [];
    define(out.services, name.value, { rpcs });
    const readArg = () => {
      expectPunct('(');
      let stream = false;
      if (isIdent(peek(), 'stream') && peek(1)?.kind === 'ident') { pos++; stream = true; }
      const type = readType();
      expectPunct(')');
      return { type, stream };
    };
    for (;;) {
      const t = next();
      if (isPunct(t, '}')) return;
      if (isPunct(t, ';')) continue;
      if (t.kind !== 'ident') fail(t.line, `unexpected '${t.value}' in service ${name.value}`);
      if (t.value === 'option') { skipStatement(); continue; }
      if (t.value !== 'rpc') fail(t.line, `unexpected '${t.value}' in service ${name.value}`);
      const rpcName = expectKind('ident', 'an rpc name');
      const input = readArg();
      const returns = next();
      if (!isIdent(returns, 'returns')) fail(returns.line, `expected 'returns' but found '${returns.value}'`);
      const output = readArg();
      if (isPunct(peek(), '{')) skipBalanced('{', '}');
      else expectPunct(';');
      const rpc = { name: rpcName.value, input: input.type, output: output.type };
      if (input.stream) rpc.inputStream = true;
      if (output.stream) rpc.outputStream = true;
      rpcs.push(rpc);
    }
  };

  while (pos < tokens.length) {
    const t = next();
    if (isPunct(t, ';')) continue;
    if (t.kind !== 'ident') fail(t.line, `unexpected '${t.value}'`);
    switch (t.value) {
      case 'syntax':
      case 'edition':
      case 'import':
      case 'option':
        skipStatement();
        break;
      case 'package':
        out.package = expectKind('ident', 'a package name').value;
        expectPunct(';');
        break;
      case 'message': parseMessage(''); break;
      case 'enum': parseEnum(''); break;
      case 'service': parseService(); break;
      case 'extend':
        expectKind('ident', 'an extendee type');
        skipBalanced('{', '}');
        break;
      default: fail(t.line, `unexpected '${t.value}'`);
    }
  }

  // The package statement can in principle follow type uses, so names are canonicalised once the file is read.
  const prefix = out.package ? `${out.package}.` : null;
  const pkgParts = out.package ? out.package.split('.') : [];
  const stripPackage = (name) => {
    const n = name.startsWith('.') ? name.slice(1) : name;
    return prefix && n.startsWith(prefix) ? n.slice(prefix.length) : n;
  };
  const declared = (name) => Object.hasOwn(out.messages, name) || Object.hasOwn(out.enums, name);
  const toLocal = (full) => (prefix ? (full.startsWith(prefix) ? full.slice(prefix.length) : null) : full);
  // Mirrors protoc: the first name component is searched from the innermost scope outwards, package scopes included.
  const canonical = (type, scope) => {
    if (type.startsWith('.')) {
      const local = toLocal(type.slice(1));
      return local !== null && declared(local) ? local : stripPackage(type);
    }
    const chain = [...pkgParts, ...(scope ? scope.split('.') : [])];
    for (let n = chain.length; n >= 0; n--) {
      const local = toLocal([...chain.slice(0, n), type].join('.'));
      if (local !== null && declared(local)) return local;
    }
    return stripPackage(type);
  };
  const canonicalType = (type, scope) => {
    const m = /^map<([^,]+),(.+)>$/.exec(type);
    return m ? `map<${canonical(m[1], scope)},${canonical(m[2], scope)}>` : canonical(type, scope);
  };
  for (const [name, message] of Object.entries(out.messages)) for (const f of message.fields) f.type = canonicalType(f.type, name);
  for (const svc of Object.values(out.services)) {
    for (const rpc of svc.rpcs) {
      rpc.input = canonical(rpc.input, '');
      rpc.output = canonical(rpc.output, '');
    }
  }
  return out;
}

/**
 * Per rpc, the messages and enums reachable from its input and output types. Expects the canonical
 * type names `parseProto` produces; scalars and types declared elsewhere are ignored.
 *
 * @param {ReturnType<typeof parseProto>} parsed
 * @returns {Map<string, {messages: Set<string>, enums: Set<string>}>} keyed `rpc:<Service>.<Rpc>`
 */
export function rpcClosures(parsed) {
  const resolve = (type) => {
    if (Object.hasOwn(parsed.messages, type)) return { kind: 'messages', name: type };
    if (Object.hasOwn(parsed.enums, type)) return { kind: 'enums', name: type };
    return null;
  };

  const out = new Map();
  for (const svcName of Object.keys(parsed.services)) {
    for (const rpc of parsed.services[svcName].rpcs) {
      const closure = { messages: new Set(), enums: new Set() };
      const visit = (type) => {
        const map = /^map<([^,]+),(.+)>$/.exec(type);
        const refs = map ? [map[1], map[2]] : [type];
        for (const ref of refs) {
          const hit = resolve(ref);
          if (!hit || closure[hit.kind].has(hit.name)) continue;
          closure[hit.kind].add(hit.name);
          if (hit.kind === 'messages') for (const f of parsed.messages[hit.name].fields) visit(f.type);
        }
      };
      visit(rpc.input);
      visit(rpc.output);
      out.set(`rpc:${svcName}.${rpc.name}`, closure);
    }
  }
  return out;
}

/** @param {ReturnType<typeof parseProto>} parsed */
export function extractProto(parsed) {
  const closures = rpcClosures(parsed);
  const rpcs = [...closures.keys()].sort();
  const messages = Object.keys(parsed.messages).sort().map((m) => `message:${m}`);
  const elementSchemas = {};
  for (const rpc of rpcs) elementSchemas[rpc] = [...closures.get(rpc).messages].sort();
  return { elements: [...rpcs, ...messages], elementSchemas };
}
