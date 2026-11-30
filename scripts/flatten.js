// Writes flat/<Name>.flat.sol: src/v4/V4.sol + src/<Name>.sol in one file, for Remix and explorer verification.
// Usage: node scripts/flatten.js ElyoraStakes "Status line"
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const [name, status = ''] = process.argv.slice(2);
if (!name) { console.error('usage: node scripts/flatten.js <ContractName> [status line]'); process.exit(1); }
const strip = s => s.replace(/^\/\/ SPDX-License-Identifier:.*\n/m, '').replace(/^pragma solidity.*\n/m, '').replace(/^import [\s\S]*?;\n/gm, '').replace(/^\n+/, '');
const v4 = strip(fs.readFileSync(path.join(root, 'src/v4/V4.sol'), 'utf8'));
const main = strip(fs.readFileSync(path.join(root, `src/${name}.sol`), 'utf8'));
const out = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ${name}, flattened into one file for Remix and explorer verification.
// Source: https://github.com/elyora-liquidity/elyora-hook (src/v4/V4.sol + src/${name}.sol)
// Compiler: solc 0.8.24, optimizer on (200 runs), viaIR: true, EVM version: shanghai.
// In Remix, pick "${name}" in the CONTRACT list (the other entries are small helper libraries).
${status ? '// ' + status + '\n' : ''}
${v4}

${main}`;
fs.writeFileSync(path.join(root, `flat/${name}.flat.sol`), out);
console.log('wrote flat/' + name + '.flat.sol');
