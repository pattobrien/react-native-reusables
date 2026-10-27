import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const FORK = {
  upstreamScope: '@rn-primitives/',
  forkScope: '@pattobrien/rn-primitives-',
  version: '1.5.3-fork.1',
} as const;

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

const EXCLUDED = [/^apps\/docs\/public\//, /(^|\/)pnpm-lock\.yaml$/];
const INSTALL_COMMAND = /\b(?:install|add)\b/;
const PRIMITIVE =
  /(?:@rn-primitives\/|@pattobrien\/rn-primitives-)([a-z0-9-]+)(@[0-9][^\s"'`)\]]*)?/g;

type Transform = (text: string) => string;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const forkName = (primitive: string) => `${FORK.forkScope}${primitive}`;
const pinned = (primitive: string) => `${forkName(primitive)}@${FORK.version}`;

const renameAll = (text: string) =>
  text.replace(PRIMITIVE, (_, primitive: string, version = '') => forkName(primitive) + version);
const pinAll = (text: string) =>
  text.replace(PRIMITIVE, (_, primitive: string) => pinned(primitive));

const primitiveOf = (spec: string) => {
  const match = new RegExp(`^${PRIMITIVE.source}$`).exec(spec);
  return match?.[1];
};

const forkDependencies = (dependencies: unknown) =>
  isRecord(dependencies)
    ? Object.fromEntries(
        Object.entries(dependencies).map(([name, range]) => {
          const primitive = primitiveOf(name);
          return primitive === undefined ? [name, range] : [forkName(primitive), FORK.version];
        })
      )
    : dependencies;

const manifest: Transform = (text) => {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error('package.json is not an object');
  if (`${JSON.stringify(raw, null, 2)}\n` !== text) {
    throw new Error(
      'package.json is not in JSON.stringify(_, null, 2) form, refusing to reformat it'
    );
  }
  const next = Object.fromEntries(
    Object.entries(raw).map(([field, value]) => [
      field,
      (DEPENDENCY_FIELDS as readonly string[]).includes(field) ? forkDependencies(value) : value,
    ])
  );
  return `${JSON.stringify(next, null, 2)}\n`;
};

const registryDefinition: Transform = (text) => {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !Array.isArray(raw.items))
    throw new Error('registry definition has no items array');
  const expected = {
    ...raw,
    items: raw.items.map((item: unknown) =>
      isRecord(item) && Array.isArray(item.dependencies)
        ? {
            ...item,
            dependencies: item.dependencies.map((spec: unknown) =>
              typeof spec === 'string' ? pinAll(spec) : spec
            ),
          }
        : item
    ),
  };
  const next = pinAll(text);
  if (!isDeepStrictEqual(JSON.parse(next), expected)) {
    throw new Error('primitive names appear outside items[].dependencies');
  }
  return next;
};

const prose: Transform = (text) =>
  text
    .split('\n')
    .map((line) => (INSTALL_COMMAND.test(line) ? pinAll(line) : renameAll(line)))
    .join('\n');

const indentOf = (line: string) => line.length - line.trimStart().length;

const catalogItem: Transform = (text) => {
  const lines = text.split('\n');
  return lines
    .map((line, index) => {
      if (/^\s*-?\s*name:\s*"?(?:@rn-primitives\/|@pattobrien\/rn-primitives-)/.test(line))
        return renameAll(line);
      const versionLine = /^(\s*)version:\s*\S+\s*$/.exec(line);
      if (versionLine === null) return line;
      const keyIndent = indentOf(line);
      const owner = lines
        .slice(0, index)
        .reverse()
        .find((candidate) => /^\s*-\s/.test(candidate) && indentOf(candidate) + 2 === keyIndent);
      return owner !== undefined &&
        primitiveOf(/name:\s*"?([^"\s]+)"?/.exec(owner)?.[1] ?? '') !== undefined
        ? `${versionLine[1]}version: ${FORK.version}`
        : line;
    })
    .join('\n');
};

const TRANSFORMS: readonly (readonly [RegExp, Transform])[] = [
  [/(^|\/)package\.json$/, manifest],
  [/^apps\/docs\/registry\/[^/]+\.json$/, registryDefinition],
  [/\.item\.ya?ml$/, catalogItem],
  [/\.mdx?$/, prose],
  [/\.[cm]?[jt]sx?$/, renameAll],
];

const root = resolve(import.meta.dirname, '..');
const self = relative(root, import.meta.filename);

const listed = spawnSync('git', ['ls-files', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
});
if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);

const changed = listed.stdout
  .split('\0')
  .filter((path) => path !== '' && path !== self && !EXCLUDED.some((pattern) => pattern.test(path)))
  .flatMap((path) => {
    const absolute = join(root, path);
    const text = readFileSync(absolute, 'utf8');
    if (!text.includes(FORK.upstreamScope) && !text.includes(FORK.forkScope)) return [];
    const transform = TRANSFORMS.find(([pattern]) => pattern.test(path))?.[1];
    if (transform === undefined)
      throw new Error(`${path} references a primitive but has no transform`);
    const next = transform(text);
    if (next === text) return [];
    writeFileSync(absolute, next);
    return [path];
  });

changed.forEach((path) => console.log(path));
console.log(`${changed.length} files rewritten to ${FORK.forkScope}*@${FORK.version}`);
