// Compiles src/ and test/mocks/ with solc-js (0.8.24, optimizer on) and writes ABI + bytecode to out/<Contract>.json
const fs = require('fs'), path = require('path'), solc = require('solc');
const root = path.join(__dirname, '..');
const sources = {};
for (const dir of ['src', 'test/mocks']) (function walk(d) {
  if (!fs.existsSync(d)) return;
  for (const f of fs.readdirSync(d)) { const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith('.sol')) sources[path.relative(root, p)] = { content: fs.readFileSync(p, 'utf8') }; }
})(path.join(root, dir));
const input = { language: 'Solidity', sources, settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'shanghai',
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } } };
const out = JSON.parse(solc.compile(JSON.stringify(input)));
let failed = false;
for (const e of out.errors || []) { if (e.severity === 'error') failed = true; console.error(e.formattedMessage); }
if (failed) process.exit(1);
fs.mkdirSync(path.join(root, 'out'), { recursive: true });
for (const file in out.contracts) for (const name in out.contracts[file]) {
  const c = out.contracts[file][name]; if (!c.evm.bytecode.object) continue;
  fs.writeFileSync(path.join(root, 'out', name + '.json'), JSON.stringify({ abi: c.abi, bytecode: '0x' + c.evm.bytecode.object, deployedBytecode: '0x' + c.evm.deployedBytecode.object }, null, 1));
  console.log(name.padEnd(16), (c.evm.deployedBytecode.object.length / 2) + ' bytes');
}
