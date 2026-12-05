import crypto from 'node:crypto';
import { md5, aesEcbDecrypt } from '../src/crypto.ts';

let pass = 0, fail = 0;
const check = (name, got, want) => {
  if (got === want) pass++;
  else { fail++; console.log(`FAIL ${name}\n  got  ${got}\n  want ${want}`); }
};

/* Sample strings only: the point is that md5 matches Node's, not which salt a
   deployment happens to use. */
const md5cases = ['', 'abc', 'token-salt-sample', 'bootstrap-salt-sample',
  '1700000000token-salt-sample', '中文测试', 'a'.repeat(200), 'x'.repeat(1000)];
for (const s of md5cases) {
  check(`md5(${JSON.stringify(s.slice(0,26))})`, md5(s), crypto.createHash('md5').update(s,'utf8').digest('hex'));
}

const key = crypto.createHash('md5').update('bootstrap-salt-sample').digest('hex');
for (const plain of [
  '{"Server":["a.com"],"jm3_Server":[["a.com","线路1"]]}',
  'A', 'hello world',
  JSON.stringify({code:200,data:{x:'中文'}}),
  'z'.repeat(5000),
]) {
  const c = crypto.createCipheriv('aes-256-ecb', Buffer.from(key,'utf8'), null);
  const enc = Buffer.concat([c.update(Buffer.from(plain,'utf8')), c.final()]).toString('base64');
  let got;
  try { got = aesEcbDecrypt(enc, key); } catch(e) { got = 'ERROR: '+e.message; }
  check(`aes256ecb(len=${plain.length})`, got, plain);
}

console.log(`=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
