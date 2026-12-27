/**
 * dsh-feiyu-voice · 浏览器半侧：输入框上方一个「语音 ON/OFF」开关。
 *
 * 它只做两件事：读 host 的开关状态、点击时写回去。
 * 真正的自动播报在 host 半侧（lib/index.mjs）：每条助手消息落盘后合成并播放。
 * 这样状态跨页面、跨会话一致，刷新也不会丢。
 */
window.__ModuleLoader__.load({
  id: "dsh-feiyu-voice",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;

    /** host 暴露的开关接口（同源，相对路径即可）。 */
    const API = "/feiyu-voice/state";

    function readState() {
      return fetch(API, { headers: { accept: "application/json" } })
        .then((r) => r.json())
        .catch(() => null);
    }

    function writeState(patch) {
      return fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      })
        .then((r) => r.json())
        .catch(() => null);
    }

    /** 开关按钮：null=还在读，true=开，false=关。 */
    function VoiceToggle() {
      const [on, setOn] = react.useState(null);
      const [busy, setBusy] = react.useState(false);

      react.useEffect(() => {
        let alive = true;
        readState().then((s) => {
          if (alive && s !== null) setOn(Boolean(s.autoSpeak));
        });
        return () => {
          alive = false;
        };
      }, []);

      const toggle = () => {
        if (busy) return;
        const next = !(on === true);
        setOn(next);
        setBusy(true);
        writeState({ autoSpeak: next }).then((s) => {
          setBusy(false);
          if (s !== null && typeof s.autoSpeak === "boolean") setOn(s.autoSpeak);
        });
      };

      const label = on === null ? "语音 …" : on ? "语音 ON" : "语音 OFF";
      const title =
        on === null
          ? "读取语音开关状态…"
          : on
            ? "自动语音回答：已开启（每条回复都会念，点击关闭）"
            : "自动语音回答：已关闭（点击开启）";

      return h(
        "button",
        {
          type: "button",
          onClick: toggle,
          disabled: on === null,
          title,
          "aria-pressed": on === true,
          style: {
            appearance: "none",
            font: "inherit",
            fontSize: "12px",
            lineHeight: "1.4",
            padding: "2px 8px",
            borderRadius: "6px",
            cursor: on === null ? "default" : "pointer",
            border: "1px solid rgba(127,127,127,.32)",
            background: on === true ? "rgba(120,220,170,.20)" : "transparent",
            color: "inherit",
            opacity: on === null ? 0.5 : on === true ? 1 : 0.65,
          },
        },
        label,
      );
    }

    /**
     * 音色循环。清单跟 lib/voices.mjs 的 VOICE_DEFS 一致（2026-12-21 起四个）：
     * 三个角色是本地 Qwen3-TTS 克隆音色，edge 是兜底。云端音色已移除。
     */
    const ENGINES = [
      { id: "aemeath", label: "爱弥斯", tip: "爱弥斯 · 本地 Qwen3-TTS 克隆（鸣潮）" },
      { id: "ningyao", label: "宁姚", tip: "宁姚 · 本地 Qwen3-TTS 克隆（剑来·翻配）" },
      { id: "yuechan", label: "月婵", tip: "月婵 · 本地 Qwen3-TTS 克隆（翻配）" },
      { id: "edge", label: "小艺", tip: "微软小艺 · 兜底" },
    ];

    function VoicePicker() {
      const [engine, setEngine] = react.useState(null);
      const [busy, setBusy] = react.useState(false);

      react.useEffect(() => {
        let alive = true;
        readState().then((s) => {
          if (!alive || s === null) return;
          const known = ENGINES.some((e) => e.id === s.voiceEngine);
          setEngine(known ? s.voiceEngine : "aemeath");
        });
        return () => {
          alive = false;
        };
      }, []);

      const pick = () => {
        if (busy || engine === null) return;
        const idx = ENGINES.findIndex((e) => e.id === engine);
        const next = ENGINES[(idx + 1) % ENGINES.length].id;
        setEngine(next);
        setBusy(true);
        writeState({ voiceEngine: next }).then((s) => {
          setBusy(false);
          if (s !== null && ENGINES.some((e) => e.id === s.voiceEngine)) {
            setEngine(s.voiceEngine);
          }
        });
      };

      const current = ENGINES.find((e) => e.id === engine);
      const label = engine === null ? "音色 …" : "音色 " + (current ? current.label : engine);
      const title = current ? "当前音色：" + current.tip + "。点击换下一个" : "读取音色…";

      return h(
        "button",
        {
          type: "button",
          onClick: pick,
          disabled: engine === null,
          title,
          style: {
            appearance: "none",
            font: "inherit",
            fontSize: "12px",
            lineHeight: "1.4",
            padding: "2px 8px",
            borderRadius: "6px",
            cursor: engine === null ? "default" : "pointer",
            border: "1px solid rgba(127,127,127,.32)",
            background:
              engine === "dafeiyu-crop" || engine === "dafeiyu-muddled"
                ? "rgba(120,200,255,.22)"
                : engine && engine !== "edge"
                  ? "rgba(150,140,255,.18)"
                  : "transparent",
            color: "inherit",
            opacity: engine === null ? 0.5 : 0.9,
          },
        },
        label,
      );
    }

    const inject = ["slots"];

    function apply(ctx) {
      ctx.slots.inject("conversation.composer.dock", () =>
        ctx.slots.register(
          {
            name: "conversation.composer.dock",
            id: "feiyu-voice-toggle",
            order: 61,
          },
          VoiceToggle,
        ),
      );
      ctx.slots.inject("conversation.composer.dock", () =>
        ctx.slots.register(
          {
            name: "conversation.composer.dock",
            id: "feiyu-voice-picker",
            order: 62,
          },
          VoicePicker,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.VoiceToggle = VoiceToggle;
    exports.VoicePicker = VoicePicker;
    return module.exports;
  },
});
