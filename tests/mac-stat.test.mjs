import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-stat-'));
process.env.MAITIAN_CONFIG = path.join(dir, 'config.json'); process.env.MAITIAN_DB = path.join(dir, 'hub.db');
fs.writeFileSync(process.env.MAITIAN_CONFIG, '{}');
const { cpuPct, macMemUsed } = await import('../src/gateway.mjs');
const core = (user, sys, idle) => ({ times: { user, nice: 0, sys, idle, irq: 0 } });

test('CPU 占用按两次快照的差算，不看开机以来的累计', () => {
  assert.equal(cpuPct([core(9000, 0, 100), core(0, 0, 0)], [core(9020, 10, 170), core(20, 0, 80)]), 25);
  assert.equal(cpuPct([core(1, 1, 1)], [core(1, 1, 1)]), null);
});
test('内存 = 匿名 − 可清除 + 固定 + 压缩器占用（12-01 本机 vm_stat）', () => {
  const out = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages wired down:                             287825.
Pages purgeable:                                4841.
Anonymous pages:                              387947.
Pages stored in compressor:                   953361.
Pages occupied by compressor:                 559704.
`;
  assert.equal(macMemUsed(out), (387947 - 4841 + 287825 + 559704) * 16384);
  assert.equal(macMemUsed(null), null);
});
