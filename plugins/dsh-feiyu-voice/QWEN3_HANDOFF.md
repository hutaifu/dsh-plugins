# QWEN3-TTS 交接卡（2026-11-06 09:00，换气流收尾）

## 做到哪（全部验证过，有 ref）

1. **Qwen3-TTS 本机跑通**：1.7B-Base fp16，模型 4.3GB 在 `D:\dsh-workspace\_voice\q3tts_models\Qwen3-TTS-12Hz-1.7B-Base`（modelscope 下的，缓存命中不会再联网）。
   - 冒烟通过：加载 6.9s、显存 4.2GB、稳态 RTF≈2.1（证据 `_voice\q3tts_smoke4.log` 08:50:08 两行 OK）
   - 试听产出：`_voice\q3tts_out\ningyao_q3.wav`（5.2s）+ `ningyao_q3_2.wav`（2.8s），参考音频用的宁姚 ny_ref_final.wav，x_vector_only_mode=True
2. **运行环境**：`_voice\q3tts-env2`（--system-site-packages + comfy.pth 继承 D:\ComfyUI\venv 的 torch 2.6+cu124）。跑任何东西必须先设：
   - `TEMP / TMP = D:\dsh-workspace\_voice\tmp`、`NUMBA_CACHE_DIR = 同下`（C 盘满，不设就无限卡死）
   - 离线三件套 `HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 MODELSCOPE_OFFLINE=1`（不设会卡在联网检查）
   - 现成范本：`_voice\q3tts_smoke.py`（含全部环境变量设置 + faulthandler 防僵死）
3. **IndexTTS2 服务已恢复**：health 四路音色全绿。注意坑：它的启动现在必须带 `PYTHONPATH=D:\dsh-workspace\_voice\tts-env`（ComfyUI 全局 transformers 被升到 5.21，缺 OffloadedCache，不带就崩）。feiyu 插件若有自己的拉起命令，这个环境变量要补进去。
4. **sox shim**：`q3tts-env2\Lib\site-packages\sox\__init__.py`，numpy 实现 norm+build_array（-6dB 峰值归一）。本机无 sox.exe。

## 没做的

- Qwen3-TTS **还没挂进 tts_server.py**（等主人听完 wav 拍板）
- 97ms 流式没做（要 vLLM-Omni serving，Windows 上能不能起未验证）
- 两个 wav 还没发给主人听（链接在上一条回复里，主人睡前的消息没听到这轮）

## 下一步（按序）

1. 等「像/不像」。像 → tts_server.py 加引擎路由（engine="q3" 走 q3tts-env2 子进程或常驻服务）；不像 → 继续磨 IndexTTS2 流式首包（STREAM_HANDOFF.md 第四张卡的五步计划）。
2. 主人说「收工关机」→ `shutdown /s /t 60`（权限 10-28 已验证过）。

## 门

- 账：`memq.cmd TTS` / 墨 08:51 那条 fact 带三个 ref
- 一手会话：`log:session-7ffa13ec-f140-43fe-8970-1911b1627673#seq=652`（往后到 seq≈760 是全过程）
