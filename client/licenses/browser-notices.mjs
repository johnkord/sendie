import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { mergeConfig } from 'vite';
import config from '../vite.config.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const text = path => readFileSync(path, 'utf8');
const manifest = dir => JSON.parse(text(join(dir, 'package.json')));
const licenseFile = /^(?:licen[cs]e|copying|unlicense)(?:$|[.-])/i;

function notices(dir) {
  const { name, version } = manifest(dir);
  const heading = `${name}@${version}`;
  const sections = [];
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const licenses = files.filter(file => licenseFile.test(file));
  if (!licenses.length) {
    if (name !== '@microsoft/signalr') throw new Error(`Missing upstream license for ${heading}`);
    // This npm tarball omits the repository's MIT license. Require the matching release.
    const upstream = `https://raw.githubusercontent.com/dotnet/aspnetcore/v${version}/LICENSE.txt`;
    sections.push(`${upstream}\n\n${text(join(root, 'licenses', `aspnetcore-${version}-LICENSE.txt`))}`);
  }
  licenses.push(...files.filter(file => /^(?:third-party[-_]notices?|notice)(?:$|[.-])/i.test(file)));
  if (name === '@microsoft/signalr') licenses.push('src/third-party-notices.txt');
  if (name === 'tailwindcss') licenses.push('src/css/LICENSE'); // Preflight has additional authors.
  for (const file of licenses) sections.push(`${file}\n\n${text(join(dir, file))}`);
  return `=== ${heading} ===\n${sections.join('\n\n')}`;
}

export default mergeConfig(config, {
  plugins: [{
    name: 'browser-distribution-notices',
    generateBundle(_options, bundle) {
      // Also cover direct re-exports, generated CSS and virtual build helpers,
      // which don't necessarily have a physical module in a rendered chunk.
      const packages = new Set([
        ...Object.keys(manifest(root).dependencies), 'tailwindcss', 'vite', 'rollup', 'esbuild',
      ].map(name => resolve(root, 'node_modules', name)));
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const [id, module] of Object.entries(chunk.modules)) {
          if (!module.renderedLength) continue;
          const dir = id.replace(/^\0/, '').match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/?]+/)?.[0];
          if (dir) packages.add(resolve(dir));
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD-PARTY-NOTICES.txt',
        source: [
          'Browser distribution: upstream notices for application dependencies and generated JS/CSS helpers.',
          'Build-tool license files may list additional components not present in the browser bundle.',
          'The self-hosted StreamSaver license is also at /streamsaver/LICENSE.',
          'For the generated TLS/WASM runtime see /pq-v2/LICENSE.{openssl,sframe,emscripten}.txt.',
          '',
          ...[...packages].sort().map(notices),
        ].join('\n\n'),
      });
    },
  }],
});
