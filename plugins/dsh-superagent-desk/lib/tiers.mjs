// dsh-superagent-desk / lib/tiers.mjs —— 分任务分模型的路由表（主人 11-05 的原话就冲这个来的）
//
// 判据：「不需要高智力的直接扔给便宜车道」。所以每个任务先落一个 tier，tier 决定车道。
// tier 由可量化的特征决定（Fast Path），不靠模型临场感觉 —— 官方实验：中性提示下
// 5 次运行 0 次委派，靠提示词分工是不稳定的。
//
// 车道名对齐本机 dsh-our-free-model 的写法：`渠道/模型`（见 D:\dsh-workspace\插件模型清单与选型指南.md）。
// 全部可被 settings.tiers 覆盖；表里写的只是默认推荐，不是唯一解。
import { readJsonSafe, writeJsonAtomic } from './store.mjs';

export const DEFAULT_TIERS = {
  // L1 机械活：改名 / 单行改 / 查语法 / 格式化 / 抽取字段 / 跑命令读输出
  light: {
    label: '机械活',
    lanes: ['qodercn/qfmodel', 'raccoon/sn-glm-5-3-flash', 'codearts/deepseek-v4.1-flash'],
    costNote: '免费 / x0.1 / 每日免费额度',
    maxTurns: 12,
    fastPath: {
      keywords: ['改名', '重命名', '格式', '排版', '查语法', '转成', '提取', '统计', '逐条', '转写', '下载', '跑一下', '列出来', '翻译成'],
      maxFiles: 2,
      maxOutputChars: 4000,
    },
  },
  // L2 日常编码 / 多文件改动 / 一般分析
  // ★ 12-06 主人裁定「优先免费的」：免费车道提到表头，router 按价排序会先选它们。
  //   qfmodel = 本机 lead 自己就在跑的模型（免费）；codearts 有每日免费额度，用尽失败 → 自动冷却换付费道。
  standard: {
    label: '日常活',
    lanes: ['qodercn/qfmodel', 'codearts/deepseek-v4.1-flash', 'raccoon/sn-deepseek-v4-1-flash', 'qodercn/qmodel_38max', 'buddy/deepseek-v4.1-flash'],
    costNote: '免费优先，付费兜底',
    maxTurns: 40,
    fastPath: {
      keywords: ['实现', '改代码', '修 bug', '写插件', '分析', '对比', '查资料', '整理'],
    },
  },
  // L3 硬骨头：复杂重构 / 疑难定位 / 长文决策 / 架构
  heavy: {
    label: '硬骨头',
    lanes: ['raccoon/sn-kimi-k3', 'workbuddy/gpt-5.6-sol', 'buddy/deepseek-v4-pro'],
    costNote: 'x1 强推理',
    maxTurns: 120,
    fastPath: {
      // heavy 词优先：同时命中 light 和 heavy → 判 heavy（宁可多花，不许把硬骨头派给便宜车道干砸）
      keywords: ['架构', '疑难', '为什么崩', '性能', '并发', '安全', '设计', '评估', '方案', '决策', '重构', '根治'],
    },
  },
  // 看图专用：视觉车道（清单里明确支持视觉的）
  vision: {
    label: '看图',
    lanes: ['qodercn/qfmodel', 'workbuddy/gpt-5.6-sol', 'raccoon/sn-deepseek-v4-1-flash'],
    costNote: '均支持视觉',
    maxTurns: 20,
    fastPath: {
      keywords: ['截图', '看图', '这张图', '界面', 'UI 稿', '扫描件', '图表', '照片'],
    },
  },
};

export const TIER_ORDER = ['light', 'standard', 'heavy', 'vision'];

/** 读路由表（settings 可覆盖单个 tier 的 lanes/判据）。 */
export function loadTiers(settingsFile) {
  const { value } = readJsonSafe(settingsFile, { defaultValue: {} });
  const over = (value && typeof value === 'object' ? value.tiers : null) ?? {};
  const out = {};
  for (const t of TIER_ORDER) {
    const base = DEFAULT_TIERS[t];
    const patch = over[t] ?? {};
    const fp = { ...(base.fastPath ?? {}), ...(patch.fastPath ?? {}) };
    // 覆盖时 keywords 走「追加」而不是替换，避免把默认判据清空导致全落 standard
    if (Array.isArray(patch.keywords)) fp.keywords = [...(base.fastPath?.keywords ?? []), ...patch.keywords];
    out[t] = { ...base, ...patch, fastPath: fp };
  }
  return out;
}

/**
 * Fast Path 分档：只用可量化特征，不调模型。
 * 返回 { tier, why, matched } —— why 要能给人看：「light 因为命中『改名』且文件数 1 ≤ 2」。
 * @param {{text:string, files?:number, needsVision?:boolean}} req
 * @param {object} tiers loadTiers() 的结果
 */
export function classifyFast(req, tiers) {
  const text = String(req?.text ?? '');
  const hits = {};
  for (const t of TIER_ORDER) {
    hits[t] = (tiers[t].fastPath?.keywords ?? []).filter((k) => k && text.includes(k));
  }
  if (req?.needsVision === true || hits.vision.length > 0) {
    return { tier: 'vision', why: `要看图（${hits.vision.slice(0, 3).join('/') || 'needsVision=true'}）`, matched: hits.vision };
  }
  if (hits.heavy.length > 0) {
    return { tier: 'heavy', why: `命中硬骨头判据 ${hits.heavy.slice(0, 3).join('/')}`, matched: hits.heavy };
  }
  const fileCount = Number.isFinite(req?.files) ? req.files : null;
  if (hits.light.length > 0 && (fileCount === null || fileCount <= tiers.light.fastPath.maxFiles)) {
    return { tier: 'light', why: `机械活判据 ${hits.light.slice(0, 3).join('/')}，文件数 ${fileCount ?? '未知'} ≤ ${tiers.light.fastPath.maxFiles}`, matched: hits.light };
  }
  if (hits.standard.length > 0) {
    return { tier: 'standard', why: `日常活判据 ${hits.standard.slice(0, 3).join('/')}`, matched: hits.standard };
  }
  if (fileCount !== null && fileCount > tiers.light.fastPath.maxFiles) {
    return { tier: 'standard', why: `涉及 ${fileCount} 个文件，超机械活上限`, matched: [] };
  }
  // 什么判据都没命中：交 Slow Path（模型研判），这里返回 null 表示「代码判不了」
  return { tier: null, why: 'Fast Path 无命中，需模型研判', matched: [] };
}

/** 车道备注：清单实测坑 —— Raccoon 首字慢（约 25.7s），要秒回的活别派它。 */
export const LANE_NOTES = {
  'raccoon/sn-deepseek-v4-1-flash': '1M+视觉，缓存命中强，首字慢（约 25s）—— 不适合要秒回的交互',
  'qodercn/qfmodel': '免费，思考可开关，白嫖首选',
  'raccoon/sn-glm-5-3-flash': 'x0.1 最便宜档',
  'codearts/deepseek-v4.1-flash': '每日免费额度（UTC+8 重置），用尽换车道',
  'raccoon/sn-kimi-k3': 'x1 强推理',
  'workbuddy/gpt-5.6-sol': 'GPT 级，限流时的第一备胎',
};

// ★ 车道价目（12-06 主人裁定「优先用免费的」）：0=白嫖，1=便宜档，2=主力付费，3=强推理付费。
//   router 选车道时先比这个数，再比失败数 —— 同档里免费永远压付费。
//   未列的车道按 2（付费）保守计，新渠道要白嫖就先登记进来。
export const LANE_COST = {
  'qodercn/qfmodel': 0,
  'codearts/deepseek-v4.1-flash': 0,   // 每日免费额度（用尽会失败 → 冷却自动换道）
  'raccoon/sn-glm-5-3-flash': 1,
  'raccoon/sn-deepseek-v4-1-flash': 2,
  'qodercn/qmodel_38max': 2,
  'buddy/deepseek-v4.1-flash': 2,
  'raccoon/sn-kimi-k3': 3,
  'workbuddy/gpt-5.6-sol': 3,
  'buddy/deepseek-v4-pro': 3,
};
export const laneCost = (lane) => LANE_COST[lane] ?? 2;

export function saveTiers(settingsFile, tiers) {
  const { value } = readJsonSafe(settingsFile, { defaultValue: {} });
  const obj = value && typeof value === 'object' ? value : {};
  obj.tiers = tiers;
  return writeJsonAtomic(settingsFile, obj);
}
