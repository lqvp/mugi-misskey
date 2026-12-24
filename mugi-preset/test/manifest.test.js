import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');

test('manifest names the mugi preset bundle', () => {
  assert.equal(pkg.name, 'mugi-preset');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
});

test('patch declares the mugi preset and tools', () => {
  assert.match(patch, /id: preset-mugi/);
  assert.match(patch, /id: mugi-dsh-plugin/);
  assert.match(patch, /id: persona/);
  assert.match(patch, /mugi_\* tools/);
});
