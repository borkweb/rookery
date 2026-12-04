// notices.ts — a build plugin that writes the third-party notices of the web UI bundle into THIRD_PARTY_NOTICES.md.
// It lists every package that a module of the bundle comes from, sorted by name, with the package's own license file
// verbatim. The part of the file before MARKER is kept as it is, so the notices of the CLI stay. A module that belongs to no
// package and is not one of the app's own files fails the build, so no bundled code goes unlisted.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Plugin } from 'vite';

export const MARKER = '## The web UI bundle';

// Code that the bundler itself adds to the bundle, with the package it comes from.
const BUNDLER_IDS: [RegExp, string][] = [
  [/^\0?rolldown\/runtime/, 'rolldown'],
  [/^\0?vite\/(preload-helper|modulepreload-polyfill)/, 'vite'],
];

type Pkg = { name: string; version: string; license: string; repository: string | null; text: string; file: string };

function packageRoot(path: string): string | null {
  const at = path.lastIndexOf(`${sep}node_modules${sep}`);
  if (at < 0) return null;
  const rest = path.slice(at + 14).split(sep);
  const parts = rest[0].startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
  return join(path.slice(0, at + 14), ...parts);
}

function repoUrl(repo: unknown): string | null {
  const raw = typeof repo === 'string' ? repo : (repo as { url?: string } | undefined)?.url;
  if (!raw) return null;
  const gh = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(raw);
  if (gh) return `https://github.com/${gh[1]}`;
  return raw.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '');
}

function readPackage(dir: string): Pkg {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).filter((f) => /^(licen[cs]e|copying)([.-].*)?$/i.test(f)).sort()[0];
  if (!file) throw new Error(`notices: ${pkg.name} has no license file`);
  const text = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n').trimEnd();
  const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? 'unknown';
  return { name: pkg.name, version: pkg.version, license, repository: repoUrl(pkg.repository), text, file };
}

export function renderNotices(pkgs: Pkg[]): string {
  const out = [
    MARKER,
    '',
    'This section covers the packages bundled into the web UI that `waystone ui` serves, in `client/ui/`. `npm --prefix ui run build` writes it from each package\'s own license file; do not edit it by hand.',
  ];
  for (const p of pkgs) {
    out.push('', `### ${p.name} ${p.version}`, '', `License: ${p.license}${p.repository ? `. Source: <${p.repository}>` : ''}. From \`${p.file}\`:`, '', '```text', p.text, '```');
  }
  return `${out.join('\n')}\n`;
}

export function notices({ root, out }: { root: string; out: string }): Plugin {
  let section = '';
  return {
    name: 'waystone-notices',
    apply: 'build',
    generateBundle(_options, bundle) {
      const ids = new Set<string>(this.getModuleIds());
      for (const f of Object.values(bundle)) {
        if (f.type === 'asset') for (const o of f.originalFileNames ?? []) ids.add(join(root, o));
        // The bundler's own runtime helpers appear only in the chunks, not in the module graph.
        if (f.type === 'chunk') for (const m of f.moduleIds) ids.add(m);
      }
      const dirs = new Set<string>();
      const strays: string[] = [];
      for (const raw of ids) {
        const helper = BUNDLER_IDS.find(([re]) => re.test(raw));
        if (helper) { dirs.add(join(root, 'node_modules', helper[1])); continue; }
        const id = raw.replace(/^\0/, '').replace(/\?.*$/, '');
        const dir = packageRoot(id);
        if (dir) { dirs.add(dir); continue; }
        const rel = relative(root, id);
        if (rel === 'index.html' || rel.startsWith(`src${sep}`) || rel.startsWith(`public${sep}`)) continue;
        strays.push(raw);
      }
      if (strays.length) this.error(`notices: no package for ${strays.join(', ')}`);
      const pkgs = [...dirs].filter((d) => existsSync(join(d, 'package.json'))).map(readPackage);
      const seen = new Map<string, Pkg>();
      for (const p of pkgs) seen.set(`${p.name}@${p.version}`, p);
      section = renderNotices([...seen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1)));
    },
    closeBundle() {
      if (!section) return;
      const current = existsSync(out) ? readFileSync(out, 'utf8') : '# Third-party notices\n';
      const at = current.indexOf(`\n${MARKER}\n`);
      const head = (at < 0 ? current : current.slice(0, at)).trimEnd();
      writeFileSync(out, `${head}\n\n${section}`);
    },
  };
}
