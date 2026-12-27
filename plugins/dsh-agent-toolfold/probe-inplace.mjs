// 验证：原地改 definition.parameters 会不会影响 validate / execute
//
// 原理（已从 DSH 源码确认）：
//   dsh-tools/lib/index.js  defineTool()
//     const parameters = parameterSchemaSpecToJsonSchema(options.parameters)
//     const validate = (args) => validateJsonSchemaValue(parameters, args, "")
//     const tool = { name, description, parameters, ..., execute(args){ validate(args); ... } }
//
//   → validate 闭包捕获的是 **局部 const parameters**，tool.parameters 只是同一引用的另一个字段。
//   → 给 tool.parameters **赋新对象**，validate 仍用旧对象。所以校验不受影响。
//   → 而 projectToolSchema() 只读 {name, description, parameters, deferLoading} 四字段，
//     给模型看的 schema 就是那个新对象。所以**折叠生效、执行不受影响**。
//
// 本脚本用纯 JS 复刻这两个函数，验证上述推理成立（不依赖包解析）。

function validateJsonSchemaValue(schema, value, path) {
  const violations = []
  if (schema.type === 'object') {
    const props = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in (value ?? {}))) violations.push(`${path}${key} is required`)
    }
    for (const [k, v] of Object.entries(value ?? {})) {
      const sub = props[k]
      if (!sub) continue
      if (sub.type === 'string' && typeof v !== 'string') violations.push(`${path}${k} must be string`)
      if (sub.type === 'number' && typeof v !== 'number') violations.push(`${path}${k} must be number`)
    }
  }
  return violations
}

// 复刻 defineTool 的关键部分
function defineTool(options) {
  const parameters = options.parameters            // 局部常量
  const validate = (args) => validateJsonSchemaValue(parameters, args, '')
  return {
    name: options.name,
    description: options.description,
    parameters,                                     // 同一引用
    async execute(args) {
      const v = validate(args)                      // 用的是局部 parameters
      if (v.length > 0) throw new Error('ToolArgsError: ' + v.join('; '))
      return options.execute(args)
    }
  }
}

// 复刻 projectToolSchema
function projectToolSchema(definition) {
  const { name, description, parameters, deferLoading } = definition
  return { name, description, parameters, ...(deferLoading === true ? { deferLoading } : {}) }
}

// ── 测试 ──
const tool = defineTool({
  name: 'demo',
  description: 'demo tool',
  parameters: {
    type: 'object',
    properties: {
      a: { type: 'string', description: 'aaa' },
      b: { type: 'number', description: 'bbb' }
    },
    required: ['a']
  },
  execute: async (args) => ({ ok: true, got: args })
})

console.log('原始 parameters 字段数:', Object.keys(tool.parameters.properties).length)
console.log('原始投影:', JSON.stringify(projectToolSchema(tool)))

// 模拟折叠：赋一个新对象（不改原对象）
const FULL = tool.parameters
tool.parameters = { type: 'object', properties: {} }

console.log('\n折叠后 parameters 字段数:', Object.keys(tool.parameters.properties).length)
console.log('折叠后投影:', JSON.stringify(projectToolSchema(tool)))

let pass = 0, fail = 0
const check = (cond, label) => { if (cond) { pass++; console.log('  ✅', label) } else { fail++; console.log('  ❌', label) } }

console.log('\n── 验证 ──')
// 1. 投影里参数确实没了
check(Object.keys(projectToolSchema(tool).parameters.properties).length === 0, '投影里参数已被折叠')

// 2. 带完整参数仍能执行
try {
  const r = await tool.execute({ a: 'hello', b: 42 })
  check(r.ok === true && r.got.b === 42, '折叠后仍能带完整参数执行')
} catch (e) { check(false, '折叠后仍能带完整参数执行 —— ' + e.message) }

// 3. 缺必填参数仍被拒绝（说明校验还在）
try {
  await tool.execute({})
  check(false, '缺必填参数仍被拒绝')
} catch (e) { check(e.message.includes('required'), '缺必填参数仍被拒绝') }

// 4. 类型错误仍被拒绝
try {
  await tool.execute({ a: 123 })
  check(false, '类型错误仍被拒绝')
} catch (e) { check(e.message.includes('must be string'), '类型错误仍被拒绝') }

// 5. 原始定义完整保留（供 tool_reveal 用）
check(FULL.properties.a.description === 'aaa', '原始完整定义可留存供 tool_reveal')

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
