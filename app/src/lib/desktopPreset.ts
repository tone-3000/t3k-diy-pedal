// Read the subset of JUCE's binary ValueTree used by .t3kpreset. No URLs or
// paths in the preset are followed. ModelCache is the only source of audio.
type Value = number | boolean | string | Uint8Array | undefined;
type Tree = { tag: string; fields: Record<string, Value>; children: Tree[] };

function malformed(): never {
  throw new Error('Invalid or incomplete desktop preset. Export the preset again.');
}

export function desktopTree(bytes: Uint8Array): Tree {
  if (bytes.length > 32 * 1024 * 1024) malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let pos = 0;
  let nodes = 0;
  function take(n: number) {
    if (pos + n > bytes.length) malformed();
    pos += n;
    return pos - n;
  }
  function count() {
    const n = bytes[take(1)];
    if (n > 4) malformed();
    let value = 0;
    for (let i = 0; i < n; i++) value += bytes[take(1)] * 256 ** i;
    return value;
  }
  function name() {
    const end = bytes.indexOf(0, pos);
    if (end <= pos || end - pos > 256) malformed();
    const start = take(end - pos + 1);
    return utf8.decode(bytes.subarray(start, end));
  }
  function property(): Value {
    const size = count();
    if (!size) return;
    const type = bytes[take(1)];
    const at = take(size - 1);
    if (type === 1 && size === 5) return view.getInt32(at, true);
    if ((type === 2 || type === 3) && size === 1) return type === 2;
    if (type === 4 && size === 9) return view.getFloat64(at, true);
    if (type === 5 && size >= 2 && bytes[pos - 1] === 0)
      return utf8.decode(bytes.subarray(at, pos - 1));
    if (type === 6 && size === 9) return Number(view.getBigInt64(at, true));
    if (type === 8) return bytes.subarray(at, pos);
    malformed();
  }
  function tree(depth: number): Tree {
    if (depth > 16 || ++nodes > 4096) malformed();
    const tag = name();
    const fields: Tree['fields'] = Object.create(null);
    const props = count();
    if (props > 256) malformed();
    for (let i = 0; i < props; i++) {
      const key = name();
      if (key in fields) malformed();
      fields[key] = property();
    }
    const children: Tree[] = [];
    const size = count();
    for (let i = 0; i < size; i++) children.push(tree(depth + 1));
    return { tag, fields, children };
  }

  take(4);
  const magic = utf8.decode(bytes.subarray(0, pos));
  if (magic === 'T3KH') {
    const length = view.getUint32(take(4), true);
    if (length === 0 || length > 65536) malformed();
    take(length);
  } else if (magic !== 'T3KB') malformed();
  const root = tree(0);
  if (root.tag !== 'T3KPreset' || (root.fields.schemaVersion ?? 1) !== 1 || pos !== bytes.length) malformed();
  return root;
}
