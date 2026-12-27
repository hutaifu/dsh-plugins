import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, resolveTargetsFromTools } from '../index.js'

const tools = [
  { name: 'pwsh', group: 'shell', label: '终端与执行', locked: false },
  { name: 'web_search', group: 'web', label: '网络检索', locked: false },
  { name: 'mcp__rea__open_binary', group: 'mcp:rea', label: 'rea · MCP', locked: false },
  { name: 'mcp__rea__analyze', group: 'mcp:rea', label: 'rea · MCP', locked: false },
  { name: 'ops_discover', group: 'toolchain', label: '工具链与维护', locked: true },
]

test('classify 分组：内置/MCP/前缀兜底', () => {
  assert.equal(classify('pwsh').id, 'shell')
  assert.equal(classify('web_search').id, 'web')
  assert.equal(classify('mcp__rea__x').id, 'mcp:rea')
  assert.equal(classify('comfyui_run').id, 'media')   // comfyui_ 归「图像与音视频」
  assert.equal(classify('some_unknown_tool').id, 'x:some')  // 认不出来的按前缀兜底
})

test('resolveTargets: all 排除 locked', () => {
  const r = resolveTargetsFromTools(tools, 'all')
  assert.equal(r.error, undefined)
  assert.ok(!r.names.includes('ops_discover'))
  assert.equal(r.names.length, 4)
})

test('resolveTargets: 精确名 / 分组 / 前缀 / 通配', () => {
  assert.deepEqual(resolveTargetsFromTools(tools, 'pwsh').names, ['pwsh'])
  assert.equal(resolveTargetsFromTools(tools, 'mcp:rea').names.length, 2)
  assert.equal(resolveTargetsFromTools(tools, 'mcp__rea__').names.length, 2)
  assert.equal(resolveTargetsFromTools(tools, 'mcp__rea__*').names.length, 2)
  assert.equal(resolveTargetsFromTools(tools, 'rea').names.length, 2)
})

test('resolveTargets: 找不到目标报错，不误伤', () => {
  const r = resolveTargetsFromTools(tools, '不存在的工具')
  assert.ok(r.error)
  assert.equal(r.names, undefined)
})

test('resolveTargets: 空目标报错', () => {
  assert.ok(resolveTargetsFromTools(tools, '  ').error)
})

test('locked 工具不能被精确关掉', () => {
  assert.ok(resolveTargetsFromTools(tools, 'ops_discover').error)
})
