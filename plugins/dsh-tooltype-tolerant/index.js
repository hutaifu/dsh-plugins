/**
 * dsh-tooltype-tolerant
 * ---------------------
 * 一次性根治「工具非字符串参数报 must be a number/array/object/boolean」。
 *
 * 根因：当前模型 function-calling 通道会把工具参数里的 number / array /
 * object / boolean 序列化成字符串，DSH 的 defineTool 严格 schema 校验
 * (validateJsonSchemaValue) 于是拒绝： "revision" must be number 之类。
 * harness 原生工具走另一条通道所以没事，DSH 插件工具全中招
 * (update_goal / workflow / job_output / web_search ...)。
 *
 * 做法：在 tools/pre-execute（dispatch 前的唯一全局 waterfall 拦截点，
 * prepend 最早执行）里，按该工具编译后的 parameters schema，把被揉坏的
 * 字符串参数归位回声明类型，再交给原工具执行。覆盖全部工具，一劳永逸，
 * 而不是像 web_search 那样逐个 scoped shadow 打补丁。
 *
 * 只改类型、不改合法值；已是正确类型的原样放过；无法安全转换的原样放过
 * （让宿主自己报真实的语义错误）。不改 DSH 安装文件，可卸载回滚。
 */

export const name = 'dsh-tooltype-tolerant';
export const inject = ['tools'];

/** 该标量字符串能否无损地转成一个有限 JSON number。 */
function toJsonNumber(raw) {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (s === '') return undefined;
  // 只接受 JSON number 语法，避免 Number() 把 0x10、Infinity 等非 JSON
  // 表达式悄悄转换成功。
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return n;
}

/** 值是否已满足 schema 声明的类型（只读判断，不做转换）。 */
function typeMatches(value, schema) {
  if (!schema || typeof schema !== 'object') return true;
  if (schema.oneOf) return schema.oneOf.some((b) => typeMatches(value, b));
  if (schema.anyOf) return schema.anyOf.some((b) => typeMatches(value, b));
  switch (schema.type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'array': return Array.isArray(value);
    case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * 按 schema 递归把一个（可能被序列化坏掉的）值归位回声明类型。
 * 纯函数：不改入参，返回新值或原值。
 */
export function coerceValue(value, schema) {
  if (!schema || typeof schema !== 'object') return value;

  // oneOf：先试各分支的转换；再挑第一个「转换后能匹配」的分支。
  // 注意：字符串常同时满足 string 分支，若它是 JSON 数组/对象的字符串化，
  // 优先还原成结构（web_search 的 queries 就是这种）。都不行就原样交宿主报错。
  if (Array.isArray(schema.oneOf)) {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed !== null && typeof parsed !== 'string') {
          for (const branch of schema.oneOf) {
            const candidate = coerceValue(parsed, branch);
            if (typeMatches(candidate, branch)) return candidate;
          }
        }
      } catch {
        // 不是 JSON 串，走下面普通分支匹配
      }
    }
    for (const branch of schema.oneOf) {
      const candidate = coerceValue(value, branch);
      if (typeMatches(candidate, branch)) return candidate;
    }
    return value;
  }

  if (Array.isArray(schema.anyOf)) {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed !== null && typeof parsed !== 'string') {
          for (const branch of schema.anyOf) {
            const candidate = coerceValue(parsed, branch);
            if (typeMatches(candidate, branch)) return candidate;
          }
        }
      } catch {
        // 不是 JSON 串，继续尝试标量分支。
      }
    }
    for (const branch of schema.anyOf) {
      const candidate = coerceValue(value, branch);
      if (typeMatches(candidate, branch)) return candidate;
    }
    return value;
  }

  switch (schema.type) {
    case 'number':
    case 'integer': {
      if (typeMatches(value, schema)) return value;
      const n = toJsonNumber(value);
      if (n === undefined) return value;
      if (schema.type === 'integer') {
        if (!Number.isInteger(n)) return value;
        return n;
      }
      return n;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    }
    case 'string': {
      // 只有参数是 number/bool 却被写成 string 才会坏；这里不反向把字符串转数字，
      // 因为那会破坏本就是字符串的字段。string 类型原样放过。
      return value;
    }
    case 'object': {
      let obj = value;
      if (typeof obj === 'string') {
        try { obj = JSON.parse(obj); } catch { return value; }
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return value;
      const props = schema.properties && typeof schema.properties === 'object'
        ? schema.properties : {};
      const out = {};
      let changed = obj !== value;
      for (const key of Object.keys(obj)) {
        const child = coerceValue(obj[key], props[key]);
        if (child !== obj[key]) changed = true;
        out[key] = child;
      }
      return changed ? out : value;
    }
    case 'array': {
      let arr = value;
      if (typeof arr === 'string') {
        try { arr = JSON.parse(arr); } catch { return value; }
      }
      if (!Array.isArray(arr)) return value;
      const itemSchema = schema.items;
      if (!itemSchema) return value;
      let changed = arr !== value;
      const out = arr.map((item) => {
        const coerced = coerceValue(item, itemSchema);
        if (coerced !== item) changed = true;
        return coerced;
      });
      return changed ? out : value;
    }
    default:
      return value;
  }
}

/** 把一次调用的参数按工具 schema 归位；返回新参数对象或原对象。 */
export function coerceArguments(toolDef, args) {
  if (!toolDef || !toolDef.parameters) return args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const schema = toolDef.parameters;
  if (schema.type !== 'object' || !schema.properties) return args;
  const props = schema.properties;
  const out = {};
  let changed = false;
  for (const key of Object.keys(args)) {
    const coerced = coerceValue(args[key], props[key]);
    if (coerced !== args[key]) changed = true;
    out[key] = coerced;
  }
  return changed ? out : args;
}

/**
 * 模型 function-calling 通道把整个参数对象的每个字段值都序列化成字符串，
 * 例如 {"limit":"100"} 或 {"query":"{\"platform\":\"host\"}"}。
 * 先整体 JSON.parse 一次（一次性还原），再按 schema 逐字段归位。
 */
export function coerceFlattenedArguments(toolDef, args) {
  if (!toolDef || !toolDef.parameters || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  const schema = toolDef.parameters;
  if (schema.type !== 'object' || !schema.properties) return args;
  let parsed = args;
  if (typeof args.__raw === 'string') {
    try {
      const decoded = JSON.parse(args.__raw);
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) parsed = decoded;
    } catch { /* keep original */ }
  }
  // 若所有值都是字符串，尝试把整个对象当作 JSON 字符串解析后的结果逐字段还原。
  // 先用 schema 直接归位（能处理 number / boolean / object / array 的字符串化值），
  // 再对仍为字符串的 object / array 字段做一次 JSON.parse 后按 schema 归位。
  const first = coerceArguments(toolDef, parsed);
  const props = schema.properties;
  let out = first;
  let changed = first !== parsed;
  for (const key of Object.keys(props)) {
    const childSchema = props[key];
    if (!childSchema || typeof childSchema !== 'object') continue;
    const expected = childSchema.type ?? (Array.isArray(childSchema.oneOf) ? 'oneOf' : '');
    if (expected !== 'object' && expected !== 'array' && expected !== 'oneOf') continue;
    const value = out[key];
    if (typeof value !== 'string') continue;
    let decoded;
    try { decoded = JSON.parse(value); } catch { continue; }
    const coerced = coerceValue(decoded, childSchema);
    if (typeMatches(coerced, childSchema)) {
      if (out === parsed) out = { ...parsed };
      out[key] = coerced;
      changed = true;
    }
  }
  return changed ? out : args;
}

export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const def = ctx.tools.get(exec.name, exec.agent);
      const coerced = coerceFlattenedArguments(def, exec.arguments);
      if (coerced !== exec.arguments) exec.arguments = coerced;
    } catch {
      // 归位是尽力而为：任何异常都不阻挡工具本身执行，让宿主按原样处理。
    }
    return next();
  }, { prepend: true });
  // 覆盖 tools/execute 层：即使 pre-execute 的作用域过滤没命中，也能在工具真正执行前归位。
  ctx.on('tools/execute', (exec, next) => {
    try {
      const def = ctx.tools.get(exec.name, exec.agent);
      const coerced = coerceFlattenedArguments(def, exec.arguments);
      if (coerced !== exec.arguments) exec.arguments = coerced;
    } catch {
      // 同上，尽力而为。
    }
    return next();
  }, { prepend: true });
}

export default { name, inject, apply };
