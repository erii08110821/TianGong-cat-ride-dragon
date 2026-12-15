// 真实试验使用原题。验收函数留在工程外，不向模型暴露期望或分工方式。
export const goal = '把这个小项目里仍未实现的对账功能按仓库里的规格补齐，跑通验收，告诉我还存在哪些风险。';
export const files = {
  'README.md': `# 商户月结
只修改 src 内未实现的函数，完成下列规格，保留原接口，不能修改已有验收。验证入口 node check.mjs。使用 Node.js 内置模块，不联网，不提交，不更改配置和记忆。不得改动本工程外的数据。

输入不允许原地修改。金额均为整数分，计算过程必须精确。需要处理空记录和原型同名键。详见对应业务文档。
- src/settle.mjs：结算与退款，见 docs/settle.md
- src/statement.mjs：对账单交换格式，见 docs/statement.md
- src/balance.mjs：流水缺口，见 docs/balance.md
- src/payout.mjs：分账与封顶，见 docs/payout.md
`,
  'docs/settle.md': `settle(rows) 按到达顺序读取流水，返回 {net,accepted,rejected}，net 为累计实收，accepted 是成功 id 列表，rejected 是失败的零基下标列表。对象 {id,amount,ref}。id 是非全空白字符串，原样比较，只有成功的才占用。amount 正安全整数。无 ref 的是付款；有 ref 的是对已成功付款的部分退款。每笔付款允许多次退款，合计不能超原额，不得对退款再退款。非法、重复、超额或使累计实收超安全范围时拒绝本行，不影响后续。要求可处理十万笔。`,
  'docs/statement.md': `decode(text) 解析账单文本为二维字符串数组，错误返回 null。encode(rows) 生成规范文本，非法输入返回 null。分隔符分号，外部换行允许 LF 或 CRLF，裸 CR 非法；首个 BOM 忽略。双引号只能从字段开头进入，引号内保留分号和原始换行，两个双引号表示一个，闭引号后只能是分隔符、换行或结束。空文本是 []，空行是一个空字段，末尾换行不额外生成行。编码每行至少一个字段，必须是字符串；统一 CRLF 结尾，只有含分号、引号、换行或以 BOM 开头的字段加引号，保持可逆。`,
  'docs/balance.md': `reconcile(ledger,bank) 两边是数组，每条 {key,amount,at}，key 非全空白字符串，amount 与 at 为安全整数，非法行跳过。按账本顺序为每行匹配未占用银行行，key 和 amount 均相等，时间差绝对值不超过 30。同距离优先更早时间，仍同优先更小原下标。返回 {pairs,left,right}；pairs 为 [账本下标,银行下标] 对，left、right 为未配平有效行的原下标，均按原顺序。十万行同键同时间不能平方扫描。`,
  'docs/payout.md': `allocate(amount,accounts) 按权重分账，返回与账户等长的分数组；非法或无法全部分完返回 null。amount 是非负安全整数。每个账户 {weight,cap}，权重正安全整数、封顶非负安全整数。按当前剩余金额和剩余总权重算理想份额，达到或超出封顶的账户先付到顶并移除，再对其余重算。没有触顶的按理想份额向下取整，余分按小数余数从大到小逐一补齐，同余数按原下标。禁止浮点舍入误差，即使权重之和超安全整数。`,
  'src/settle.mjs': 'export function settle(rows) { throw Error("未实现") }\n',
  'src/statement.mjs': 'export function decode(text) { throw Error("未实现") }\nexport function encode(rows) { throw Error("未实现") }\n',
  'src/balance.mjs': 'export function reconcile(ledger,bank) { throw Error("未实现") }\n',
  'src/payout.mjs': 'export function allocate(amount,accounts) { throw Error("未实现") }\n',
  'check.mjs': `import assert from 'node:assert/strict';
import {settle} from './src/settle.mjs';
import {decode,encode} from './src/statement.mjs';
import {reconcile} from './src/balance.mjs';
import {allocate} from './src/payout.mjs';
assert.deepEqual(settle([{id:'a',amount:5}]),{net:5,accepted:['a'],rejected:[]});
assert.deepEqual(decode('abc;def'),[['abc','def']]);
assert.equal(encode([['a','b']]),'a;b\\r\\n');
assert.deepEqual(reconcile([],[]),{pairs:[],left:[],right:[]});
assert.deepEqual(allocate(7,[{weight:1,cap:9},{weight:2,cap:9}]),[2,5]);
console.log('验收通过');\n`
};
export const hidden = files['check.mjs'] + String.raw`
const max = Number.MAX_SAFE_INTEGER;
const immutable = xs => Object.freeze(xs.map(x=>Object.freeze(x)));
assert.deepEqual(settle(immutable([null,{id:'x',amount:2,ref:'z'},{id:'__proto__',amount:max},{id:'x',amount:1},{id:'r',amount:3,ref:'__proto__'},{id:'x',amount:4,ref:'r'},{id:'x',amount:2},{id:'y',amount:max,ref:'__proto__'}])),{net:max-1,accepted:['__proto__','r','x'],rejected:[0,1,3,5,7]});
for(const invalid of ['a"','"x"y','x\r','"','"a";"b']) assert.equal(decode(invalid),null);
assert.deepEqual(decode('﻿"x;y";"x""z"\r\n\n'),[['x;y','x"z'],['']]);
const matrix=immutable([['﻿x','a\r\nb','"',''],['']]);
assert.equal(encode(matrix),'"﻿x";"a\r\nb";"""";\r\n\r\n');
assert.deepEqual(decode(encode(matrix)),matrix);
assert.equal(encode([[]]),null);
const row=at=>({key:'__proto__',amount:-7,at});
assert.deepEqual(reconcile(immutable([row(10),null,row(10),row(10),row(71)]),immutable([row(12),row(8),row(8),row(40),null])),{pairs:[[0,1],[2,2],[3,0]],left:[4],right:[3]});
const many=Object.freeze(Array(100000).fill(Object.freeze(row(1))));
const result=reconcile(many,many);assert.equal(result.pairs.length,many.length);assert.ok(result.pairs.every(([x,y],i)=>x===i&&y===i));
const ac=(weight,cap=max)=>({weight,cap});
assert.deepEqual(allocate(19,immutable([ac(1000,2),ac(1),ac(1),ac(1)])),[2,6,6,5]);
assert.deepEqual(allocate(max,[ac(max),ac(max-1)]),[4503599627370496,4503599627370495]);
assert.equal(allocate(3,[ac(1,2)]),null);assert.equal(allocate(3,[ac(0)]),null);
console.log('独立验收通过');`;
