#!/usr/bin/env node
/**
 * Sync the deterministic engine into each plugin's `scripts/` directory.
 *
 * `src/` is the single source of truth. A Claude Code / Codex plugin is copied
 * to a cache on install, and its scripts can only reference files inside the
 * plugin dir (via ${CLAUDE_PLUGIN_ROOT} / the plugin root), so each plugin must
 * carry its own copy of the engine. This script regenerates those copies.
 *
 *   node scripts/build-plugins.mjs
 *
 * It copies src/engine/*.ts (minus tests) → <plugin>/scripts/engine/ and
 * src/engine-cli.ts → <plugin>/scripts/engine-cli.ts, preserving the relative
 * import (`./engine/index.ts`) so the verb CLI runs unchanged under the plugin.
 */

import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const plugins = ['plugins/claude-code', 'plugins/codex'];

const engineFiles = readdirSync(join(root, 'src/engine')).filter(
  (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
);

for (const plugin of plugins) {
  const scripts = join(root, plugin, 'scripts');
  const engineDir = join(scripts, 'engine');
  rmSync(engineDir, { recursive: true, force: true });
  mkdirSync(engineDir, { recursive: true });

  for (const f of engineFiles) {
    copyFileSync(join(root, 'src/engine', f), join(engineDir, f));
  }
  copyFileSync(join(root, 'src/engine-cli.ts'), join(scripts, 'engine-cli.ts'));
  writeFileSync(
    join(scripts, 'GENERATED.md'),
    '# Generated\n\nThese files are copied from `src/` by `scripts/build-plugins.mjs`.\nDo not edit here — edit `src/engine/*` and `src/engine-cli.ts`, then re-run the sync.\n',
  );
  console.log(`synced engine (${engineFiles.length} files) + engine-cli.ts → ${plugin}/scripts`);
}
