'use strict';
const assert = require('node:assert/strict');
const { violation } = require('../tools/check-forge.js');

// Assemble examples so the lint can also check this file.
for (const name of ['GitHub', 'forgejo', 'GITLAB']) {
  const literal = "'" + name + "'";
  for (const example of [
    'backend === ' + literal, literal + ' != backend', 'case ' + literal + ':',
    'backend eq ' + literal, 'backend =~ /' + name + '/',
    '"' + name + '" == backend', 'backend !==\n`' + name + '`',
  ]) {
    assert.equal(violation('tests/example.js', '\n' + example), 2, example);
    assert.equal(violation('app/sync-providers.js', example), null);
  }
  assert.equal(violation('app/example.js', 'const backend = ' + literal), null);
}
assert.equal(violation('app/example.js', "backend === 's3'"), null);
console.log('forge comparison lint ok');
