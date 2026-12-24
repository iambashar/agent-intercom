// Guards a release: matching version strings, and every runtime file in the npm package.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('every version string matches package.json, and the changelog has an entry for it', () => {
  const server = JSON.parse(read('server.json'));
  assert.strictEqual(server.version, pkg.version, 'server.json version');
  assert.strictEqual(server.packages[0].version, pkg.version, 'server.json packages[0].version');
  assert.strictEqual(JSON.parse(read('plugin/.claude-plugin/plugin.json')).version, pkg.version, 'plugin.json version');
  assert.ok(read('CHANGELOG.md').split('\n').some((l) => l.startsWith(`## [${pkg.version}]`)), `CHANGELOG.md has no "## [${pkg.version}]" heading`);
});

test('the npm package includes every file the code needs at run time', () => {
  for (const f of ['cli.js', 'server.js', 'pushd.js', 'codex-ws.js', 'agy-register.sh', 'bridge.sh']) {
    assert.ok(pkg.files.includes(f), `${f} is missing from "files" in package.json`);
    assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} does not exist`);
  }
});
