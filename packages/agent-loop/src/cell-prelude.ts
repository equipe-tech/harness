import { cellImageByteLimit } from '@harness/contracts/cell-script'

import { outputCapacity } from './bounded-output.ts'
import type { HostMessage } from './cell-protocol.ts'
import { cellKeyLimit, cellValueLimit } from './cell-values.ts'

const cellPrelude = (
  readResult: string,
  extraArgs = '',
  pendingVar = 'pending',
  flushArg = 'flush',
  randomPatch = '',
) => `(invoke, print, catalog, lookup, access, suspend${extraArgs}) => {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const ScriptError = Error;
  const InvalidValue = TypeError;
  const Limit = RangeError;
  const isArray = Array.isArray;
  const finite = Number.isFinite;
  const { create, getPrototypeOf, getOwnPropertyDescriptor, hasOwn, setPrototypeOf, prototype } = Object;
  const ownKeys = Reflect.ownKeys;
  const copyJson = (value, budget, depth) => {
    budget.left -= typeof value === 'string' ? value.length + 2 : 1;
    if (budget.left < 0 || depth > 64) throw new Limit('Cell value exceeds the size or depth limit.');
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || finite(value)) return value;
    if (typeof value !== 'object') throw new InvalidValue('Expected a JSON value.');
    const array = isArray(value);
    const proto = getPrototypeOf(value);
    if (!array && proto !== null && proto !== prototype) throw new InvalidValue('Expected a plain JSON object.');
    const names = ownKeys(value);
    if (array && names.length !== value.length + 1) throw new InvalidValue('Expected a dense JSON array.');
    const copy = array ? setPrototypeOf([], null) : create(null);
    const length = array ? names.length - 1 : names.length;
    for (let i = 0; i < length; i++) {
      const key = array ? i : names[i];
      const field = getOwnPropertyDescriptor(value, key);
      if (typeof key === 'symbol' || !field || !field.enumerable || !hasOwn(field, 'value')) {
        throw new InvalidValue('Expected a JSON data property.');
      }
      if (!array) budget.left -= key.length + 3;
      copy[key] = copyJson(field.value, budget, depth + 1);
    }
    return copy;
  };
  const validKey = RegExp.prototype.test.bind(/^[^\\x00\\uD800-\\uDFFF]+$/u);
  const checkKey = key => {
    if (typeof key !== 'string' || !key.length || key.length > ${cellKeyLimit} || !validKey(key)) {
      throw new InvalidValue('Expected a nonempty cell key of at most ${cellKeyLimit} bytes.');
    }
  };
  const store = function (key, value) {
    checkKey(key);
    if (arguments.length < 2) throw new InvalidValue('Expected store(key, value).');
    const json = value === undefined ? null : stringify(copyJson(value, { left: ${cellValueLimit} }, 0));
    if ((json !== null && json.length > ${cellValueLimit}) || !access(key, json)) throw new Limit('Cell storage limit exceeded.');
  };
  const load = key => {
    checkKey(key);
    const json = access(key);
    if (json === false) throw new Limit('Cell storage limit exceeded.');
    return json === undefined ? undefined : parse(json);
  };
  const render = value => typeof value === 'string' ? value : stringify(value);
  const slice = Function.call.bind(String.prototype.slice);
  const typed = getPrototypeOf(Uint8Array.prototype);
  const kind = Function.call.bind(getOwnPropertyDescriptor(typed, Symbol.toStringTag).get);
  const byteLength = Function.call.bind(getOwnPropertyDescriptor(typed, 'byteLength').get);
  const image = value => {
    const string = typeof value === 'string';
    if (!string && (kind(value) !== 'Uint8Array' || !byteLength(value))) {
      throw new InvalidValue('Expected base64 or Uint8Array.');
    }
    if (string ? value.length > ${Math.ceil(cellImageByteLimit / 3) * 4 + 32} : byteLength(value) > ${cellImageByteLimit}) {
      throw new Limit('Cell image too large.');
    }
    const accepted = print(value);
    if (accepted === false) throw new InvalidValue('Expected a PNG, JPEG, GIF or WebP image.');
    if (!accepted) throw new Limit('Cell image output limit exceeded.');
    canYield = true;
  };
  const half = ${outputCapacity / 2};
  const suffix = value => slice(value, -half - 1);
  let live = 2 * half;
  let head = '';
  let tail = '';
  let pending = false;
  let canYield = true;
  const flush = (final, yielding) => {
    if (yielding && !canYield) return;
    if ((pending || yielding) && print(pending ? head : undefined, suffix(tail), final, yielding)) {
      head = tail = '';
      pending = false;
      if (yielding) canYield = false;
    }
  };
  const append = value => {
    const space = half - head.length;
    if (space > 0) head += slice(value, 0, space);
    if (value.length > space + half) {
      tail = suffix(value);
    } else if (value.length > space) {
      tail += slice(value, space);
      if (tail.length > 2 * half) tail = suffix(tail);
    }
  };
  const text = value => {
    const line = render(value) ?? 'undefined';
    if (pending) append('\\n');
    append(line);
    pending = true;
    canYield = true;
    live -= line.length + 128;
    if (live >= 0) flush();
  };
  const tools = Object.create(null);
  const keys = Object.keys;
  const api = request => {
    if (request === undefined) return keys(tools);
    const ranked = typeof request !== 'string';
    if (!ranked && tools[request] === undefined) {
      throw new ScriptError('Unknown tool. Use api() for the available names.');
    }
    const key = ranked ? stringify(request) : request;
    if (typeof key !== 'string' || (ranked && key.length > 4096)) throw new InvalidValue('Invalid tool search.');
    const answer = lookup(key, ranked);
    if (answer === false) throw new Limit('Cell help limit exceeded.');
    if (answer === undefined) {
      if (ranked) throw new InvalidValue('Use api({query, namespace?, limit?}) with limit 1-12.');
      throw new ScriptError('Unknown tool. Use api() for the available names.');
    }
    return ranked ? parse(answer) : answer;
  };
  for (const name of parse(catalog)) {
    tools[name] = async (args) => {
      const error = new ScriptError();
      const ${pendingVar} = invoke(name, stringify(args ?? {}), error.stack, ${flushArg});
      canYield = true;
      ${readResult}
      if (response._tag === 'Failure') {
        error.message = response.message;
        throw error;
      }
      return response.value;
    };
  }${randomPatch}
  delete globalThis.Atomics;
  delete globalThis.SharedArrayBuffer;
  Object.defineProperties(globalThis, {
    tools: { value: Object.freeze(tools) },
    text: { value: text },
    ...(suspend ? {
      suspend: { value: () => ({ then: resolve => resolve(suspend()) }) },
    } : {
      api: { value: api },
      yield_control: { value: () => flush(false, true) },
      image: { value: image },
    }),
    ...(access ? { store: { value: store }, load: { value: load } } : {}),
  });
  return {
    flush,
    render(result) {
      const value = render(result.value);
      return value && value.length > 2 * half ? slice(value, 0, half) + suffix(value) : value;
    }
  };
}`

export const prelude = cellPrelude('const response = parse(await pending);')

const textPrefix = 's'

const seededRandom = `
  if (seed) {
    let a = 0, b = 0, c = 0, d = 0, seeded = false;
    const next32 = () => {
      if (!seeded) {
        seeded = true;
        a = seed(0) >>> 0;
        b = seed(1) >>> 0;
        c = seed(2) >>> 0;
        d = seed(3) >>> 0;
      }
      const t = (a + b | 0) + d | 0;
      d = d + 1 | 0;
      a = b ^ (b >>> 9);
      b = c + (c << 3) | 0;
      c = (c << 21 | c >>> 11) + t | 0;
      return t >>> 0;
    };
    const random = () => ((next32() >>> 5) * 67108864 + (next32() >>> 6)) / 9007199254740992;
    Object.defineProperty(Math, 'random', { value: random, writable: true, configurable: true });
  }`

export const pooledPrelude = {
  source: cellPrelude(
    `const packet = await pendingCall;
      if (packet[0] === ${JSON.stringify(textPrefix)}) return slice(packet, 1);
      const response = parse(packet);`,
    ', seed',
    'pendingCall',
    'pending ? flush : undefined',
    seededRandom,
  ),
  encode: (result: Extract<HostMessage, { _tag: 'Result' }>['result']) =>
    result._tag === 'Success' && typeof result.value === 'string'
      ? textPrefix + result.value
      : JSON.stringify(result),
}
