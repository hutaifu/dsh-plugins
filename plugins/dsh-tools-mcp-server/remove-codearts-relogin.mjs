// 把 codearts-web 的「重新登录」菜单项去掉，只留「打开页面看一眼」。
//
// 为什么这个选项必须去掉（不是偏好问题，是它坏了）：
//   它打开的是 https://passport.huaweicloud.com/identityengine/portal/login
//   而 passport.huaweicloud.com 在**华为自己的权威 DNS**（vip3/vip4.alidns.com）
//   直接回 NXDOMAIN —— 境内所有公共 DNS（114/阿里/腾讯/8.8.8.8）同样 NXDOMAIN。
//   那个域名已经从华为的 DNS 里摘掉了（老版 IAM 入口），现在活着的是
//   auth.huaweicloud.com（HTTP 200，IP 49.4.112.125 / 117.78.12.125）。
//   所以这个选项点了必然白屏 —— 它就是「华为根本没反应」的直接原因。
//
// 改三处：
//   1. model-catalog.json          —— 菜单选项里删掉 relogin
//   2. acp-codearts-web.mjs        —— CONFIG_OPTIONS 删 relogin；doAction 删 relogin 分支；
//                                     错误提示改成「用『打开码道页面看一眼』重新登录」
//   3. acp-codearts-web.mjs        —— --relogin 命令行入口：它本来就打开 DEV_URL（不是 passport），
//                                     但文案说「重新登录」，改成统一的说法
//
// 幂等：靠标记判断。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = path.join(os.homedir(), '.dsh', 'dsh-ntr')
const CATALOG = path.join(HOME, 'model-catalog.json')
const SHIM = path.join(HOME, 'codearts-web', 'acp-codearts-web.mjs')

const MARK = '__ntr-no-relogin-2026-11-20__'

// ---------- 1. model-catalog.json ----------
{
  const raw = fs.readFileSync(CATALOG, 'utf8')
  const j = JSON.parse(raw)
  const agent = j.agents?.['codearts-web']
  if (!agent) throw new Error('model-catalog.json 里没有 agents.codearts-web')
  const extras = agent.catalog?.extras ?? []
  let touched = 0
  for (const ex of extras) {
    if (!Array.isArray(ex.choices)) continue
    const before = ex.choices.length
    ex.choices = ex.choices.filter(c => c.value !== 'relogin')
    touched += before - ex.choices.length
    if (ex.choices.length) {
      ex.currentValue = ex.choices.some(c => c.value === ex.currentValue)
        ? ex.currentValue
        : (ex.choices.find(c => c.value === 'idle')?.value ?? ex.choices[0].value)
    }
  }
  if (touched === 0 && !raw.includes(MARK)) {
    throw new Error('model-catalog.json 里没找到 relogin 选项 —— 可能已经改过了')
  }
  j[MARK] = 'relogin 选项已移除（passport.huaweicloud.com 在华为权威 DNS 里是 NXDOMAIN，该入口必然白屏）'
  fs.writeFileSync(CATALOG, JSON.stringify(j, null, 2), 'utf8')
  console.log(`catalog: removed ${touched} relogin choice(s)`)
}

// ---------- 2 & 3. acp-codearts-web.mjs ----------
{
  let src = fs.readFileSync(SHIM, 'utf8')
  const before = src.length
  let changed = 0

  // 2a. CONFIG_OPTIONS 里的 relogin 项
  const optOld = `    { value: 'relogin', name: '🔑 弹出窗口重新登录（登完别关窗，最小化挂着）' },\n`
  if (src.includes(optOld)) { src = src.replace(optOld, ''); changed++ }

  // 2b. doAction 里的 relogin 分支：show/relogin 合并成只有 show
  const actOld = `  if (v === 'relogin' || v === 'show') {
    await closeBrowser(); // 独占 profile，登录才落盘
    const exe = EDGE_CANDIDATES.find(existsSync);
    const args = [\`--remote-debugging-port=\${PORT}\`, \`--user-data-dir=\${PROFILE}\`, '--no-first-run'];
    if (v === 'relogin') args.push('https://passport.huaweicloud.com/identityengine/portal/login?service=' + encodeURIComponent(DEV_URL));
    else args.push(DEV_URL);
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return v === 'relogin' ? '已弹登录窗口。⚠️ 登录后【别关窗口】，最小化挂着——华为云登录态跟着这个窗口活；窗口一关就掉。垫片下次提问会直接复用这个窗口（它占着 9333 口）。' : '已弹显形窗口，可在里面手动切模型/模式。用完【别硬关】，最小化挂着；要收回请用「收回去」（优雅关闭会先落盘）。';
  }`
  const actNew = `  if (v === 'show') {
    await closeBrowser(); // 独占 profile，登录才落盘
    const exe = EDGE_CANDIDATES.find(existsSync);
    const args = [\`--remote-debugging-port=\${PORT}\`, \`--user-data-dir=\${PROFILE}\`, '--no-first-run', DEV_URL];
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    // ★ 不再单独提供「重新登录」选项（2026-11-20）：那个入口打开的是
    //   passport.huaweicloud.com —— 华为已把它从 DNS 里摘掉（权威 NS 直接回
    //   NXDOMAIN，境内所有公共 DNS 同样），点开必然白屏。
    //   现在只有一个入口：打开码道页面，登录态过期时页面自己会跳登录页。
    return '已弹显形窗口（码道页面），在里面登录或手动切模型/模式都行。用完【别硬关】，最小化挂着；要收回请用「收回去」（优雅关闭会先落盘）。';
  }`
  if (src.includes(actOld)) { src = src.replace(actOld, actNew); changed++ }

  // 2c. 错误提示里的「重新登录」指引
  const errOld1 = `      if (v === 'LOGIN') throw new Error('华为云登录态过期。用 ntr 菜单「码道控制台→重新登录」；登录后 cookie 会自动持久化 30 天，关窗口/重启电脑都不掉');`
  const errNew1 = `      if (v === 'LOGIN') throw new Error('华为云登录态过期。用 ntr 菜单「码道控制台→打开码道页面看一眼」，在弹出的窗口里登录即可；登录后 cookie 会自动持久化 30 天，关窗口/重启电脑都不掉');`
  if (src.includes(errOld1)) { src = src.replace(errOld1, errNew1); changed++ }

  const errOld2 = `      throw new Error('华为云登录态过期。用 ntr 菜单「码道控制台→重新登录」，或在终端跑 acp-codearts-web.cmd --relogin');`
  const errNew2 = `      throw new Error('华为云登录态过期。用 ntr 菜单「码道控制台→打开码道页面看一眼」，在弹出的窗口里登录即可');`
  if (src.includes(errOld2)) { src = src.replace(errOld2, errNew2); changed++ }

  // 2d. 顶部的 LOGIN 判定（注释里提到 passport 是对的，那是识别用的）
  //     —— 不动。识别登录页仍然要认 passport（老书签打不开，但识别逻辑留着无害）。

  // 3. --relogin 命令行入口：文案统一（它本来就打开 DEV_URL，不是 passport）
  const cmdOld = `  console.log('已弹出 Edge 窗口（profile: ' + PROFILE + '）。⚠️ 登录成功后【不要关窗口】，最小化挂着即可——网页登录态活在窗口进程里，关掉就掉。');`
  const cmdNew = `  console.log('已弹出 Edge 窗口（码道页面，profile: ' + PROFILE + '）。如需登录，在页面里登录即可。⚠️ 登录成功后【不要关窗口】，最小化挂着即可——网页登录态活在窗口进程里，关掉就掉。');`
  if (src.includes(cmdOld)) { src = src.replace(cmdOld, cmdNew); changed++ }

  if (changed > 0) fs.writeFileSync(SHIM, src, 'utf8')
  console.log(`shim: ${changed} edit(s), ${before} -> ${src.length} bytes`)
}

// ---------- 反向测试：所有标记必须真的不在了 ----------
{
  const cat = fs.readFileSync(CATALOG, 'utf8')
  const shim = fs.readFileSync(SHIM, 'utf8')
  const checks = [
    ['catalog 无 relogin 选项', !/"value"\s*:\s*"relogin"/.test(cat)],
    ['catalog 无「弹出窗口重新登录」', !cat.includes('弹出窗口重新登录')],
    ['shim CONFIG_OPTIONS 无 relogin', !/\{ value: 'relogin'/.test(shim)],
    ['shim 不再打开 passport 登录页', !shim.includes('passport.huaweicloud.com/identityengine')],
    ['shim 仍有「打开码道页面看一眼」', shim.includes('打开码道页面看一眼')],
    ['shim 仍有 show 分支', shim.includes("if (v === 'show')")],
    ['shim 仍有 hide 分支', shim.includes("if (v === 'hide')")],
    ['shim 仍有 --relogin 命令行入口', shim.includes("process.argv[2] === '--relogin'")],
  ]
  console.log('\n=== checks ===')
  let ok = true
  for (const [name, pass] of checks) {
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
    if (!pass) ok = false
  }
  if (!ok) process.exit(1)
  console.log('\n全部通过')
}
