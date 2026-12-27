import { coerceArguments, coerceValue } from './index.js';

let pass = 0, fail = 0;
function eq(label, got, want) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; console.log('PASS', label, '=>', a); }
  else { fail++; console.log('FAIL', label, 'got', a, 'want', b); }
}

// update_goal: revision 被序列化成字符串 "2"
const goalSchema = {
  type: 'object',
  properties: {
    goal_id: { type: 'string' },
    revision: { type: 'number' },
    action: { type: 'string' },
    max_goal_rounds: { type: 'number' },
  },
};
eq('goal revision string->number',
  coerceArguments({ parameters: goalSchema }, { goal_id: 'g1', revision: '2', action: 'complete' }),
  { goal_id: 'g1', revision: 2, action: 'complete' });
eq('goal already number untouched',
  coerceArguments({ parameters: goalSchema }, { goal_id: 'g1', revision: 2, action: 'complete' }),
  { goal_id: 'g1', revision: 2, action: 'complete' });

// job_output: boolean + number
const jobSchema = {
  type: 'object',
  properties: { job_id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } },
};
eq('job bool+num',
  coerceArguments({ parameters: jobSchema }, { job_id: 'j1', wait: 'true', timeout_ms: '5000' }),
  { job_id: 'j1', wait: true, timeout_ms: 5000 });

// workflow: meta 对象 + args 对象被 JSON 字符串化
const wfSchema = {
  type: 'object',
  properties: {
    script: { type: 'string' },
    meta: { type: 'object', properties: { name: { type: 'string' }, phases: { type: 'array', items: { type: 'object', properties: {} } } } },
    args: { type: 'object', properties: {} },
    run_in_background: { type: 'boolean' },
  },
};
eq('workflow meta/args json-string->object',
  coerceArguments({ parameters: wfSchema }, {
    script: 'return 1',
    meta: '{"name":"x","phases":[{"title":"p"}]}',
    args: '{"files":["a"]}',
    run_in_background: 'false',
  }),
  { script: 'return 1', meta: { name: 'x', phases: [{ title: 'p' }] }, args: { files: ['a'] }, run_in_background: false });

// web_search: queries 数组被 JSON 字符串化（双重保险）
const wsSchema = {
  type: 'object',
  properties: { queries: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } },
};
eq('web_search queries json-string->array',
  coerceArguments({ parameters: wsSchema }, { queries: '["a","b"]' }),
  { queries: ['a', 'b'] });
eq('web_search plain string stays string',
  coerceArguments({ parameters: wsSchema }, { queries: 'hello' }),
  { queries: 'hello' });

// integer
eq('integer string->int', coerceValue('3', { type: 'integer' }), 3);
eq('integer 1.5 stays', coerceValue('1.5', { type: 'integer' }), '1.5');
// 非法数不动
eq('garbage number stays', coerceValue('abc', { type: 'number' }), 'abc');
eq('hex number stays', coerceValue('0x10', { type: 'number' }), '0x10');
eq('json exponent accepted', coerceValue('1e3', { type: 'number' }), 1000);
eq('anyOf json-string->array', coerceValue('["x"]', {
  anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
}), ['x']);
// 已是数组不动
eq('array stays', coerceValue(['a'], { type: 'array', items: { type: 'string' } }), ['a']);

console.log(`\nTOTAL pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
