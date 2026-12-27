/**
 * dsh-mic · 浏览器半侧：输入框上方一个「听我说 ON/OFF」开关。
 *
 * 它只做两件事：读 host 的开关状态、点击时写回去。
 * 真正拉起/杀掉 mic.py 在 host 半侧（index.mjs）—— 浏览器不许 spawn 本地程序。
 * 状态落在 ~/.dsh/mic/state.json，所以跨页面、跨会话、刷新都不丢。
 *
 * ★ `running` 不是从状态文件读的，是 host **现算**的（看进程还活着没有）。
 *   这两件事必须分开：文件里写 `on: true` 只代表「用户想听」，
 *   进程崩了、起不来、被杀了，都得让按钮说实话 —— 显示 ON 而没人在听，
 *   是比不工作更坏的一种坏。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mic',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const react = require('react');
    const h = react.createElement;

    /** host 暴露的开关接口（同源，相对路径即可）。 */
    const API = '/mic/state';

    function readState() {
      return fetch(API, { headers: { accept: 'application/json' } })
        .then((r) => r.json())
        .catch(() => null);
    }

    function writeState(patch) {
      return fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
        .then((r) => r.json())
        .catch(() => null);
    }

    /**
     * 开关按钮。
     *
     * 三种状态要分清，别混成一个布尔：
     *   · `on === null`  —— 还在读，先别让人点
     *   · `on && running`—— 真的在听
     *   · `on && !running`—— 用户想听，但进程不在（崩了/起不来）→ 红一下，别装没事
     */
    function MicToggle() {
      const [on, setOn] = react.useState(null);
      const [running, setRunning] = react.useState(false);
      const [busy, setBusy] = react.useState(false);
      const [err, setErr] = react.useState('');

      const apply = (s) => {
        if (!s) return;
        if (typeof s.on === 'boolean') setOn(s.on);
        if (typeof s.running === 'boolean') setRunning(s.running);
        if (s.error) setErr(String(s.error));
        else if (s.ok) setErr('');
      };

      react.useEffect(() => {
        let alive = true;
        readState().then((s) => {
          if (alive) apply(s);
        });
        return () => {
          alive = false;
        };
      }, []);

      /**
       * 开着的时候每 5 秒对一次账。
       *
       * 为什么必须有：进程可能自己死掉（设备被别的程序抢走、python 崩了），
       * 而页面不会自己知道。不对账的话按钮会一直亮着 GREEN —— 又是一个「报假信」。
       */
      react.useEffect(() => {
        if (on !== true) return undefined;
        const t = setInterval(() => {
          readState().then((s) => {
            if (s) apply(s);
          });
        }, 5000);
        return () => clearInterval(t);
      }, [on]);

      const toggle = () => {
        if (busy || on === null) return;
        const next = !on;
        setOn(next);
        setBusy(true);
        writeState({ on: next }).then((s) => {
          setBusy(false);
          if (s) apply(s);
        });
      };

      const live = on === true && running;
      const broken = on === true && !running;

      let label;
      if (on === null) label = '听我说 …';
      else if (live) label = '听我说 ON';
      else if (broken) label = '听我说 ✕';
      else label = '听我说 OFF';

      let title;
      if (on === null) title = '读取麦克风开关状态…';
      else if (live) title = '正在听麦克风：你说的话会转成文字送进来。点击关闭';
      else if (broken) title = '开关是开的，但捕获进程没在跑' + (err ? `：${err}` : '。点击重试或关闭');
      else title = '麦克风已关闭（点击开始听你说话）';

      return h(
        'button',
        {
          type: 'button',
          onClick: toggle,
          disabled: on === null || busy,
          title,
          'aria-pressed': on === true,
          style: {
            appearance: 'none',
            font: 'inherit',
            fontSize: '12px',
            lineHeight: '1.4',
            padding: '2px 8px',
            borderRadius: '6px',
            cursor: on === null || busy ? 'default' : 'pointer',
            border: '1px solid ' + (broken ? 'rgba(230,120,120,.65)' : 'rgba(127,127,127,.32)'),
            background: live
              ? 'rgba(120,220,170,.20)'
              : broken
                ? 'rgba(230,120,120,.18)'
                : 'transparent',
            color: 'inherit',
            opacity: on === null ? 0.5 : 0.95,
          },
        },
        label,
      );
    }

    const inject = ['slots'];

    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'dsh-mic-toggle',
            // 61/62 是 feiyu-voice 占的（语音开关、音色）。挨着排，别撞号。
            order: 63,
          },
          MicToggle,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.MicToggle = MicToggle;
    return module.exports;
  },
});
