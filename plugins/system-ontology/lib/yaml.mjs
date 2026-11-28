import { stripBom } from './json.mjs';

export class YamlUnsupportedError extends Error {
  constructor(construct, line, detail) {
    super(`unsupported YAML (${construct}) at line ${line}${detail ? `: ${detail}` : ''}`);
    this.name = 'YamlUnsupportedError';
    this.line = line;
    this.construct = construct;
  }
}

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function setKey(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function guardIndicator(ch, no) {
  if (ch === '&') throw new YamlUnsupportedError('anchor', no);
  if (ch === '*') throw new YamlUnsupportedError('alias', no);
  if (ch === '!') throw new YamlUnsupportedError('tag', no);
  if (ch === '%' || ch === '@' || ch === '`') throw new YamlUnsupportedError('reserved indicator', no);
}

const isSeqEntry = (t) => t === '-' || t.startsWith('- ');
const isComplexKey = (t) => t === '?' || t.startsWith('? ');

function resolveScalar(s) {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (/^[-+]?[0-9]+$/.test(s)) {
    const n = Number(s);
    // Integers beyond 2^53 would silently lose digits; ids stay exact as strings.
    return Number.isSafeInteger(n) ? n : s;
  }
  if (/^0o[0-7]+$/.test(s)) return parseInt(s.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(s)) return Number(s);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(s)) return s[0] === '-' ? -Infinity : Infinity;
  if (s === '.nan' || s === '.NaN' || s === '.NAN') return NaN;
  return s;
}

function prepare(text) {
  const raws = stripBom(text).replace(/\r\n?/g, '\n').split('\n');
  if (raws.length > 1 && raws[raws.length - 1] === '') raws.pop();
  const lines = [];
  let started = false;
  for (let i = 0; i < raws.length; i++) {
    const raw = raws[i];
    const ws = /^[ \t]*/.exec(raw)[0];
    const rest = raw.slice(ws.length);
    const blank = rest.trim() === '';
    const comment = !blank && rest[0] === '#';
    const line = { no: i + 1, raw, indent: ws.length, tab: ws.includes('\t'), text: rest.trimEnd(), blank, comment };
    if (!blank && !comment) {
      if (ws === '' && /^---(\s|$)/.test(raw)) {
        if (started) throw new YamlUnsupportedError('multi-document', line.no);
        const tail = raw.slice(3).trim();
        if (tail && tail[0] !== '#') throw new YamlUnsupportedError('document marker content', line.no);
        started = true;
        line.blank = true;
      } else if (ws === '' && /^\.\.\.(\s|$)/.test(raw)) {
        for (let j = i + 1; j < raws.length; j++) {
          const t = raws[j].trim();
          if (t !== '' && t[0] !== '#') throw new YamlUnsupportedError('multi-document', j + 1);
        }
        break;
      } else if (ws === '' && raw[0] === '%' && !started) {
        throw new YamlUnsupportedError('directive', line.no);
      } else {
        started = true;
      }
    }
    lines.push(line);
  }
  return lines;
}

function quotedEnd(t) {
  const q = t[0];
  for (let i = 1; i < t.length; i++) {
    if (q === '"' && t[i] === '\\') i++;
    else if (t[i] === q) {
      if (q === "'" && t[i + 1] === "'") i++;
      else return i;
    }
  }
  return -1;
}

function splitKey(t, no) {
  const c = t[0];
  if (c === '"' || c === "'") {
    const end = quotedEnd(t);
    if (end < 0) return null;
    const m = /^\s*:(?:\s+|$)/.exec(t.slice(end + 1));
    if (!m) return null;
    const src = new Src([{ no, raw: '' }], 1, t.slice(0, end + 1));
    return { key: parseQuoted(src), rest: t.slice(end + 1 + m[0].length).trim() };
  }
  if (c === '[' || c === '{') return null;
  const m = /:(?:\s|$)/.exec(t);
  if (!m) return null;
  const hash = t.search(/\s#/);
  if (hash !== -1 && hash < m.index) return null;
  return { key: t.slice(0, m.index).trimEnd(), rest: t.slice(m.index + 1).trim() };
}

function cutComment(t) {
  const idx = t.search(/\s#/);
  return idx === -1 ? { text: t, commented: false } : { text: t.slice(0, idx).trimEnd(), commented: true };
}

class Src {
  constructor(lines, next, s) {
    this.lines = lines;
    this.next = next;
    this.s = s;
    this.i = 0;
    this.mapDepth = 0;
  }

  no() {
    return this.lines[Math.min(this.next, this.lines.length) - 1].no;
  }

  more() {
    if (this.mapDepth > 0) throw new YamlUnsupportedError('flow mapping spanning lines', this.no());
    if (this.next >= this.lines.length) {
      throw new YamlUnsupportedError('syntax', this.no(), 'unterminated flow collection or quoted scalar');
    }
    this.s += `\n${this.lines[this.next++].raw}`;
  }

  finish() {
    if (!/^(\s+#.*|\s*)$/.test(this.s.slice(this.i))) {
      throw new YamlUnsupportedError('syntax', this.no(), 'unexpected content after value');
    }
  }
}

const ESCAPES = {
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: ' ', P: ' ',
};
const HEX_ESCAPES = { x: 2, u: 4, U: 8 };

function skipInlineWs(src) {
  while (src.s[src.i] === ' ' || src.s[src.i] === '\t') src.i++;
}

function parseQuoted(src) {
  const q = src.s[src.i++];
  let out = '';
  let keep = 0;
  for (;;) {
    if (src.i >= src.s.length) src.more();
    const ch = src.s[src.i++];
    if (ch === q) {
      if (q === "'" && src.s[src.i] === "'") {
        out += "'";
        src.i++;
        keep = out.length;
        continue;
      }
      return out;
    }
    if (ch === '\n') {
      out = out.slice(0, keep) + out.slice(keep).trimEnd();
      let breaks = 1;
      for (;;) {
        skipInlineWs(src);
        if (src.i >= src.s.length) src.more();
        if (src.s[src.i] !== '\n') break;
        src.i++;
        breaks++;
      }
      out += breaks === 1 ? ' ' : '\n'.repeat(breaks - 1);
      keep = out.length;
    } else if (ch === '\\' && q === '"') {
      if (src.i >= src.s.length) src.more();
      const e = src.s[src.i++];
      if (e === '\n') {
        skipInlineWs(src);
      } else if (e in HEX_ESCAPES) {
        const digits = src.s.slice(src.i, src.i + HEX_ESCAPES[e]);
        if (digits.length !== HEX_ESCAPES[e] || !/^[0-9a-fA-F]+$/.test(digits)) {
          throw new YamlUnsupportedError('syntax', src.no(), `bad \\${e} escape`);
        }
        const cp = parseInt(digits, 16);
        if (cp > 0x10ffff) throw new YamlUnsupportedError('syntax', src.no(), `\\${e}${digits} is not a code point`);
        out += String.fromCodePoint(cp);
        src.i += digits.length;
      } else if (e in ESCAPES) {
        out += ESCAPES[e];
      } else {
        throw new YamlUnsupportedError('syntax', src.no(), `unknown escape \\${e}`);
      }
      keep = out.length;
    } else {
      out += ch;
    }
  }
}

function skipFlowWs(src) {
  for (;;) {
    const c = src.s[src.i];
    if (c === undefined) {
      src.more();
    } else if (c === ' ' || c === '\t' || c === '\n') {
      src.i++;
    } else if (c === '#' && /\s/.test(src.s[src.i - 1])) {
      while (src.i < src.s.length && src.s[src.i] !== '\n') src.i++;
    } else {
      return c;
    }
  }
}

function flowPlain(src) {
  const start = src.i;
  for (;;) {
    if (src.i >= src.s.length) {
      src.more();
      continue;
    }
    const c = src.s[src.i];
    if (c === ',' || c === '[' || c === ']' || c === '{' || c === '}') break;
    if (c === ':') {
      const n = src.s[src.i + 1];
      if (n === undefined || /[\s,[\]{}]/.test(n)) break;
    }
    if (c === '#' && /\s/.test(src.s[src.i - 1])) break;
    src.i++;
  }
  const text = src.s.slice(start, src.i).replace(/\s*\n\s*/g, ' ').trim();
  if (text === '') throw new YamlUnsupportedError('syntax', src.no(), 'empty flow entry');
  return text;
}

function flowValue(src) {
  const c = skipFlowWs(src);
  guardIndicator(c, src.no());
  if (c === '[') return flowSeq(src);
  if (c === '{') return flowMap(src);
  if (c === '"' || c === "'") return parseQuoted(src);
  return resolveScalar(flowPlain(src));
}

function flowSeq(src) {
  src.i++;
  const out = [];
  for (;;) {
    if (skipFlowWs(src) === ']') {
      src.i++;
      return out;
    }
    out.push(flowValue(src));
    const d = skipFlowWs(src);
    if (d === ',') src.i++;
    else if (d === ']') {
      src.i++;
      return out;
    } else if (d === ':') throw new YamlUnsupportedError('flow single-pair mapping', src.no());
    else throw new YamlUnsupportedError('syntax', src.no(), `unexpected "${d}" in flow sequence`);
  }
}

function flowMap(src) {
  src.i++;
  src.mapDepth++;
  const out = {};
  for (;;) {
    let c = skipFlowWs(src);
    if (c === '}') {
      src.i++;
      break;
    }
    if (c === '[' || c === '{') throw new YamlUnsupportedError('complex key', src.no());
    guardIndicator(c, src.no());
    const key = c === '"' || c === "'" ? parseQuoted(src) : flowPlain(src);
    if (hasOwn(out, key)) throw new YamlUnsupportedError('duplicate key', src.no(), key);
    c = skipFlowWs(src);
    let value = null;
    if (c === ':') {
      src.i++;
      c = skipFlowWs(src);
      if (c !== ',' && c !== '}') value = flowValue(src);
      c = skipFlowWs(src);
    }
    setKey(out, key, value);
    if (c === ',') src.i++;
    else if (c === '}') {
      src.i++;
      break;
    } else throw new YamlUnsupportedError('syntax', src.no(), `unexpected "${c}" in flow mapping`);
  }
  src.mapDepth--;
  return out;
}

function foldLines(arr) {
  let out = '';
  let prev = null;
  let blanks = 0;
  for (const l of arr) {
    if (l === '') {
      blanks++;
      continue;
    }
    if (prev === null) out = '\n'.repeat(blanks) + l;
    else if (/^[ \t]/.test(prev) || /^[ \t]/.test(l)) out += '\n'.repeat(blanks + 1) + l;
    else out += blanks ? '\n'.repeat(blanks) + l : ` ${l}`;
    prev = l;
    blanks = 0;
  }
  return out;
}

class Parser {
  constructor(lines) {
    this.lines = lines;
    this.pos = 0;
  }

  sig() {
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos];
      if (!l.blank && !l.comment) {
        if (l.tab) throw new YamlUnsupportedError('tab indentation', l.no);
        return l;
      }
      this.pos++;
    }
    return null;
  }

  node(parent) {
    const l = this.lines[this.pos];
    const t = l.text;
    if (isSeqEntry(t)) return this.seq(l.indent);
    if (isComplexKey(t)) throw new YamlUnsupportedError('complex key', l.no);
    guardIndicator(t[0], l.no);
    if (splitKey(t, l.no)) return this.map(l.indent);
    return this.inline(t, parent, l.no);
  }

  seq(n) {
    const out = [];
    for (;;) {
      const l = this.sig();
      if (!l || l.indent < n) break;
      if (l.indent > n) throw new YamlUnsupportedError('indentation', l.no, 'unexpected indent');
      if (!isSeqEntry(l.text)) break;
      const rest = l.text.slice(1);
      const body = rest.trimStart();
      if (body === '' || body[0] === '#') {
        this.pos++;
        const next = this.sig();
        out.push(next && next.indent > n ? this.node(n) : null);
      } else {
        this.lines[this.pos] = { ...l, indent: n + 1 + (rest.length - body.length), text: body };
        out.push(this.node(n));
      }
    }
    return out;
  }

  map(n) {
    const out = {};
    for (;;) {
      const l = this.sig();
      if (!l || l.indent < n) break;
      if (l.indent > n) throw new YamlUnsupportedError('indentation', l.no, 'unexpected indent');
      if (isSeqEntry(l.text)) throw new YamlUnsupportedError('indentation', l.no, 'unexpected sequence entry');
      if (isComplexKey(l.text)) throw new YamlUnsupportedError('complex key', l.no);
      guardIndicator(l.text[0], l.no);
      const kv = splitKey(l.text, l.no);
      if (!kv) throw new YamlUnsupportedError('syntax', l.no, 'expected "key:"');
      if (kv.key === '') throw new YamlUnsupportedError('empty key', l.no);
      if (kv.key === '<<') throw new YamlUnsupportedError('merge key', l.no);
      if (hasOwn(out, kv.key)) throw new YamlUnsupportedError('duplicate key', l.no, kv.key);
      let value = null;
      if (kv.rest === '' || kv.rest[0] === '#') {
        this.pos++;
        const next = this.sig();
        if (next && next.indent > n) value = this.node(n);
        else if (next && next.indent === n && isSeqEntry(next.text)) value = this.seq(n);
      } else {
        value = this.inline(kv.rest, n, l.no);
      }
      setKey(out, kv.key, value);
    }
    return out;
  }

  inline(text, parent, no) {
    const c = text[0];
    guardIndicator(c, no);
    if (c === '|' || c === '>') return this.blockScalar(text, parent, no);
    if (c === '"' || c === "'" || c === '[' || c === '{') {
      const src = new Src(this.lines, this.pos + 1, text);
      const value = c === '[' ? flowSeq(src) : c === '{' ? flowMap(src) : parseQuoted(src);
      src.finish();
      this.pos = src.next;
      return value;
    }
    if (isSeqEntry(text)) throw new YamlUnsupportedError('indentation', no, 'sequence entry not allowed here');
    return this.plain(text, parent);
  }

  plain(first, parent) {
    const first1 = cutComment(first);
    let value = first1.text;
    let done = first1.commented;
    let blanks = 0;
    let end = this.pos + 1;
    for (let j = this.pos + 1; !done && j < this.lines.length; j++) {
      const l = this.lines[j];
      if (l.blank) {
        blanks++;
        continue;
      }
      if (l.comment || l.indent <= parent) break;
      if (l.tab) throw new YamlUnsupportedError('tab indentation', l.no);
      const c = cutComment(l.text);
      value += (blanks ? '\n'.repeat(blanks) : ' ') + c.text;
      blanks = 0;
      end = j + 1;
      done = c.commented;
    }
    if (/:(\s|$)/.test(value)) {
      throw new YamlUnsupportedError('syntax', this.lines[this.pos].no, 'mapping values are not allowed here');
    }
    this.pos = end;
    return resolveScalar(value);
  }

  blockScalar(header, parent, no) {
    const m = /^(?:([1-9])([+-])?|([+-])([1-9])?)?$/.exec(header.slice(1).replace(/\s+#.*$/, '').trim());
    if (!m) throw new YamlUnsupportedError('syntax', no, 'bad block scalar header');
    const chomp = m[2] || m[3] || '';
    const digit = m[1] || m[4];
    let blockIndent = digit ? parent + Number(digit) : null;
    const entries = [];
    let j = this.pos + 1;
    for (; j < this.lines.length; j++) {
      const l = this.lines[j];
      if (l.blank) {
        entries.push({ blank: true, raw: l.raw });
        continue;
      }
      const spaces = /^ */.exec(l.raw)[0].length;
      if (spaces <= parent) break;
      if (blockIndent === null) blockIndent = spaces;
      else if (spaces < blockIndent) {
        if (l.comment) break;
        throw new YamlUnsupportedError('indentation', l.no, 'block scalar line indented less than its first line');
      }
      entries.push({ blank: false, raw: l.raw });
    }
    this.pos = j;
    const content = entries.map((e) => (e.blank ? '' : e.raw.slice(blockIndent)));
    let trailing = 0;
    while (entries.length > 0 && entries[entries.length - 1].blank) {
      entries.pop();
      content.pop();
      trailing++;
    }
    if (content.length === 0) return chomp === '+' ? '\n'.repeat(trailing) : '';
    const body = header[0] === '|' ? content.join('\n') : foldLines(content);
    return body + (chomp === '-' ? '' : '\n') + (chomp === '+' ? '\n'.repeat(trailing) : '');
  }
}

export function parseYaml(text) {
  const parser = new Parser(prepare(String(text)));
  if (!parser.sig()) return null;
  const value = parser.node(-1);
  const extra = parser.sig();
  if (extra) throw new YamlUnsupportedError('syntax', extra.no, 'unexpected content');
  return value;
}
