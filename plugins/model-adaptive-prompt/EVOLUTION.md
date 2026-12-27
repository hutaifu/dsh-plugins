# 模型提示词自动演进

## 当前状态

`model-adaptive-prompt` 已经可以按模型加载提示词。自动演进分为三个阶段：

1. 模型或评审模型提交候选版本
2. DSH 运行 A/B 对照并记录指标
3. 达到门槛后晋级，失败自动保留候选并可回滚

## 候选记录

每个候选都需要有同一任务集上的对照数据：

```json
{
  "model": "deepseek-v4.1",
  "candidate": "deepseek-v41-20261227-a",
  "createdAt": "2026-12-27T00:00:00+08:00",
  "evidence": ["重复读取同一文件 3 次", "完成后继续枚举等价方案"],
  "metrics": {
    "runs": 5,
    "successRate": 1.0,
    "baselineTokens": 10000,
    "candidateTokens": 8800,
    "baselineToolCalls": 12,
    "candidateToolCalls": 9,
    "regressions": 0
  },
  "judge": {
    "approved": true,
    "reason": "减少工具往返，验证率不变"
  }
}
```

## 晋级门槛

- 至少 3 次同类任务
- 成功率至少 95%
- 回归率不超过 5%
- token 至少改善 5%，或工具调用/耗时有可靠改善
- 必须有评审结果
- 初期 `autoPromote=false`，只自动生成建议，人工确认后晋级

## 为什么不能让模型直接改生产提示词

模型可能通过减少验证、删掉工具调用或增加更长的规则来制造虚假收益。因此生产文件只能由演进控制器在指标达标后替换，并保留历史版本。
