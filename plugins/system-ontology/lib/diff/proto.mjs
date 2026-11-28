import { rpcClosures } from '../extract/proto.mjs';

const sortedKeys = (obj) => Object.keys(obj).sort();

function rpcMap(parsed) {
  const map = new Map();
  for (const svc of sortedKeys(parsed.services)) for (const rpc of parsed.services[svc].rpcs) map.set(`rpc:${svc}.${rpc.name}`, rpc);
  return map;
}

/**
 * Diffs two parsed `.proto` files. `affects` lists the rpcs whose transitive input/output closure
 * (in either version) contains the changed message or enum.
 *
 * @param {ReturnType<typeof import('../extract/proto.mjs').parseProto>} oldParsed
 * @param {ReturnType<typeof import('../extract/proto.mjs').parseProto>} newParsed
 * @returns {import('./index.mjs').Change[]}
 */
export function diffProto(oldParsed, newParsed) {
  const changes = [];
  const oldClosures = rpcClosures(oldParsed);
  const newClosures = rpcClosures(newParsed);

  const affectedBy = (kind, name) => {
    const hits = new Set();
    for (const closures of [oldClosures, newClosures]) for (const [rpc, c] of closures) if (c[kind].has(name)) hits.add(rpc);
    return [...hits].sort();
  };
  const push = (element, change, rule, detail, affects) => changes.push({ element, change, rule, detail, affects });

  if (oldParsed.package !== newParsed.package) {
    const all = [...new Set([...oldClosures.keys(), ...newClosures.keys()])].sort();
    push('package', 'breaking', 'package-changed', `package changed from ${oldParsed.package ?? '(none)'} to ${newParsed.package ?? '(none)'}; every rpc path changes`, all);
  }

  const oldRpcs = rpcMap(oldParsed);
  const newRpcs = rpcMap(newParsed);
  for (const [element, rpc] of oldRpcs) {
    const now = newRpcs.get(element);
    if (!now) { push(element, 'breaking', 'removed-rpc', `${element} was removed`, [element]); continue; }
    const typeChanges = [
      ['input', rpc.input, now.input],
      ['output', rpc.output, now.output],
      ['input stream', !!rpc.inputStream, !!now.inputStream],
      ['output stream', !!rpc.outputStream, !!now.outputStream],
    ];
    for (const [what, before, after] of typeChanges) {
      if (before !== after) push(element, 'breaking', 'type-changed', `${what} changed from ${before} to ${after}`, [element]);
    }
  }
  for (const element of newRpcs.keys()) {
    if (!oldRpcs.has(element)) push(element, 'additive', 'added-rpc', `${element} was added`, [element]);
  }

  for (const name of sortedKeys(oldParsed.messages)) {
    const element = `message:${name}`;
    if (!Object.hasOwn(newParsed.messages, name)) {
      push(element, 'breaking', 'removed-message', `message ${name} was removed`, affectedBy('messages', name));
      continue;
    }
    diffFields(name, oldParsed.messages[name].fields, newParsed.messages[name].fields, (rule, change, field, detail) =>
      push(`${element}.${field}`, change, rule, detail, affectedBy('messages', name)));
  }

  for (const name of [...new Set([...sortedKeys(oldParsed.enums), ...sortedKeys(newParsed.enums)])].sort()) {
    const before = new Map((Object.hasOwn(oldParsed.enums, name) ? oldParsed.enums[name] : []).map((v) => [v.name, v.number]));
    const after = new Map((Object.hasOwn(newParsed.enums, name) ? newParsed.enums[name] : []).map((v) => [v.name, v.number]));
    const affects = affectedBy('enums', name);
    for (const [value, number] of before) {
      const element = `enum:${name}.${value}`;
      if (!after.has(value)) push(element, 'breaking', 'removed-field', `enum value ${value} was removed from ${name}`, affects);
      else if (after.get(value) !== number) {
        push(element, 'breaking', 'field-renumbered', `enum value ${name}.${value} moved from ${number} to ${after.get(value)}`, affects);
      }
    }
    for (const value of after.keys()) {
      if (!before.has(value)) push(`enum:${name}.${value}`, 'additive', 'added-field', `enum value ${value} was added to ${name}`, affects);
    }
  }

  return changes;
}

const shape = (f) => `${f.label === 'repeated' ? 'repeated ' : ''}${f.type}`;

function diffFields(message, oldFields, newFields, emit) {
  const newByName = new Map(newFields.map((f) => [f.name, f]));
  const newByNumber = new Map(newFields.map((f) => [f.number, f]));
  const matchedNew = new Set();

  const compareTypes = (before, after, field) => {
    if (shape(before) !== shape(after)) {
      emit('type-changed', 'breaking', field, `${message}.${field} changed from ${shape(before)} to ${shape(after)}`);
    } else if ((before.label === 'required') !== (after.label === 'required')) {
      emit('type-changed', 'breaking', field, `${message}.${field} is ${after.label === 'required' ? 'now' : 'no longer'} required`);
    }
  };

  for (const before of oldFields) {
    const same = newByName.get(before.name);
    if (same) {
      matchedNew.add(same);
      if (same.number !== before.number) {
        emit('field-renumbered', 'breaking', before.name, `${message}.${before.name} moved from field number ${before.number} to ${same.number}`);
      }
      compareTypes(before, same, before.name);
      continue;
    }
    const renamed = newByNumber.get(before.number);
    if (renamed && !matchedNew.has(renamed) && !oldFields.some((f) => f.name === renamed.name)) {
      matchedNew.add(renamed);
      emit('renamed-field-source-breaking', 'breaking', before.name,
        `${message}.${before.name} was renamed to ${renamed.name} at field number ${before.number}: wire-compatible, breaks generated code`);
      compareTypes(before, renamed, before.name);
      continue;
    }
    emit('removed-field', 'breaking', before.name, `${message}.${before.name} (field ${before.number}) was removed`);
  }

  for (const added of newFields) {
    if (matchedNew.has(added)) continue;
    const required = added.label === 'required';
    emit('added-field', required ? 'breaking' : 'additive', added.name,
      `${message}.${added.name} (field ${added.number}) was added${required ? ' as required' : ''}`);
  }
}
