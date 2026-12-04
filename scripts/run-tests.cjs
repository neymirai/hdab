'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const directory = path.join(__dirname, 'tests');
const tests = fs.readdirSync(directory).filter(name => /^test-.*\.cjs$/.test(name)).sort();
let failed = 0;
for (const name of tests) {
  console.log(`\n${name}`);
  const result = spawnSync(process.execPath, [path.join(directory, name)], {
    cwd: root,
    stdio: 'inherit',
    timeout: 30_000,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      HDAB_DISABLE_COMPONENT_UPDATES: '1'
    })
  });
  if (result.error) console.error(result.error.message);
  if (result.error || result.status !== 0) failed++;
}
console.log(`\n${tests.length - failed}/${tests.length} test suites passed.`);
process.exitCode = failed ? 1 : 0;
