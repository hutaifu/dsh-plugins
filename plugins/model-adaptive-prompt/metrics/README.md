# 运行指标

`runs.jsonl` 每行一条任务运行记录。字段：

```json
{"at":"2026-12-27T02:00:00+08:00","model":"deepseek-v4.1","promptVersion":"deepseek-v41.md","task":"修复测试","success":true,"tokens":1200,"toolCalls":4,"retries":0,"durationMs":30000,"regression":false}
```

不要只用 token 判断好坏；成功率、回归率、工具调用和重试次数一起评估。
