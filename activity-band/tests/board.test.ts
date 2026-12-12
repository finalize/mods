import { describe, expect, test } from 'claude-code/testing'

import { EMPTY, KEEP, agentEnded, agentsChecked, batchEnded, classify, clean, duration, finish, gauge, rowsOf, shortModel, spawned, start, turnEnded } from '../hooks/board'
import type { Board, Station } from '../types'

const begin = (b: Board, id: string, at = 0, station: Station = 'shell', by?: string): Board =>
  start(b, { id, station, label: id, startedAt: at, ...(by === undefined ? {} : { by }) })

const ids = (b: Board, max = 10): string[] => rowsOf(b, max).map(e => e.id)

const running = (b: Board): string[] => b.entries.filter(e => e.status === 'run').map(e => e.id)

// 設計の判断: 帯はずっと画面に残るので、認証情報が混ざり得る入力の中身は出さない
describe('ラベルに入力の中身を出さない', () => {
  const SECRET = 'sk-secret-123'
  const cases: [string, Record<string, unknown>, string][] = [
    ['Bash', { command: `curl -H "Authorization: ${SECRET}" https://x.example`, description: 'API を呼ぶ' }, 'API を呼ぶ'],
    ['Bash', { command: `/usr/bin/curl -H ${SECRET}` }, 'curl'],
    ['Bash', { command: `TOKEN=${SECRET} deploy` }, 'コマンド'],
    ['WebFetch', { url: `https://user:${SECRET}@x.example/a?key=${SECRET}` }, 'x.example'],
    ['WebFetch', { url: SECRET }, 'WebFetch'],
    ['WebSearch', { query: SECRET }, 'WebSearch'],
    ['Grep', { pattern: SECRET, path: '/a/b/c' }, 'Grep b/c'],
    ['Edit', { file_path: '/Users/me/app/src/main.ts', new_string: SECRET }, 'Edit src/main.ts'],
    ['Agent', { prompt: SECRET, description: 'ページを読む' }, 'ページを読む'],
    ['mcp__claude_ai_Figma__get_screenshot', { token: SECRET }, 'Figma: get_screenshot'],
    // 長いパスを先に切り詰めると、末尾2つのつもりで途中の要素が出ていた
    ['Read', { file_path: `/private/${SECRET}/${'a'.repeat(96)}/src/a.ts` }, 'Read src/a.ts'],
    ['Skill', { skill: `search ${SECRET}` }, 'search'],
  ]
  for (const [tool, input, label] of cases) {
    test(`${tool} → ${label}`, () => {
      expect(classify(tool, input).label).toBe(label)
    })
  }
})

test('ラベルは改行や制御文字を含まない1行になる', () => {
  expect(clean('一行目\n二行目\u001b[31m赤')).toBe('一行目 二行目 [31m赤')
})

test('実行中の行が先、それぞれ新しい順に出る', () => {
  let b = begin(begin(EMPTY, 'long-1'), 'long-2')
  for (const id of ['a', 'b', 'c']) b = finish(begin(b, id), id, 'ok', 1)
  expect(ids(b, 4)).toEqual(['long-2', 'long-1', 'c', 'b'])
})

describe('覚えておく行数', () => {
  test('1件ずつ終わったとき: 完了した行は新しい30件、実行中の行は落とさない', () => {
    let b = begin(EMPTY, 'long')
    for (let i = 0; i < 100; i++) b = finish(begin(b, `n${i}`), `n${i}`, 'ok', 1)
    expect(b.entries.length).toBe(KEEP + 1)
    expect(ids(b, 2)).toEqual(['long', 'n99'])
    expect(b.counts.shell).toBe(101)
  })

  test('まとめて終わったとき: 同じ上限に収まる', () => {
    let b = EMPTY
    for (let i = 0; i < 100; i++) b = begin(b, `n${i}`)
    expect(turnEnded(b, 1).entries.length).toBe(KEEP)
  })
})

describe('サブエージェント', () => {
  const launched = spawned(begin(EMPTY, 'tool-1', 0, 'agent'), 'agent-1', 'tool-1', '調べる', 1)

  test('Agent ツールの行に結びつき、二重に数えない', () => {
    expect(ids(launched)).toEqual(['tool-1'])
    expect(launched.counts.agent).toBe(1)
  })

  test('ツールが先に返っても、エージェントが終わるまで実行中', () => {
    const returned = turnEnded(batchEnded(finish(launched, 'tool-1', 'ok', 2), new Set(['tool-1']), 2), 3)
    expect(running(returned)).toEqual(['tool-1'])
    expect(rowsOf(agentEnded(returned, 'agent-1', 'ok', 9), 1)[0]).toMatchObject({ status: 'ok', endedAt: 9 })
  })

  // 2026-12-12 に実物で見た順。バックグラウンドの起動では、ツールの完了が起動の記録より先に届き、行が2つになっていた
  test('ツールの完了が先に届いても、同じ1行が実行中に戻る', () => {
    const b = spawned(finish(begin(EMPTY, 'tool-1', 0, 'agent'), 'tool-1', 'ok', 1), 'agent-1', 'tool-1', '調べる', 2)
    expect(b.entries).toEqual([{ id: 'tool-1', station: 'agent', label: 'tool-1', startedAt: 0, status: 'run', runs: 'agent-1' }])
    expect(b.counts.agent).toBe(1)
  })

  test('ツール呼び出しの無い起動（/subtask など）は、自分の行を持つ', () => {
    const b = spawned(EMPTY, 'fork-1', '', '別件', 1)
    expect(rowsOf(b, 1)[0]).toMatchObject({ label: '別件', station: 'agent', status: 'run' })
  })

  test('終わると、自分の残した呼び出しだけを閉じる。子や兄弟のエージェントは残す', () => {
    let b = begin(launched, 'own-call', 1, 'shell', 'agent-1')
    b = spawned(begin(b, 'child', 1, 'agent', 'agent-1'), 'agent-2', 'child', '孫', 1)
    b = begin(b, 'child-call', 1, 'shell', 'agent-2')
    const ended = agentEnded(b, 'agent-1', 'ok', 5)
    expect(running(ended)).toEqual(['child', 'child-call'])
    expect(running(agentEnded(ended, 'agent-2', 'err', 6))).toEqual([])
  })

  test('終わりの知らせを取りこぼしても、一覧に居なければ閉じる。確かめた後に始まった行には触れない', () => {
    const b = spawned(begin(launched, 'new', 8, 'agent'), 'agent-2', 'new', '後', 8)
    expect(running(agentsChecked(b, new Set(['agent-1']), 5, 9))).toEqual(['tool-1', 'new'])
    expect(running(agentsChecked(b, new Set(), 5, 9))).toEqual(['new'])
  })
})

test('許可されなかった呼び出しは、組の結果がそろった時点で拒否になる', () => {
  let b = finish(begin(begin(begin(EMPTY, 'ok'), 'denied'), 'other'), 'ok', 'ok', 1)
  b = batchEnded(b, new Set(['ok', 'denied']), 2)
  expect(b.entries.map(e => e.status)).toEqual(['ok', 'deny', 'run'])
  expect(b.faults).toBe(1)
})

test('中断で返らなかった本体の呼び出しはターンの終わりに閉じるが、失敗には数えない', () => {
  const ended = turnEnded(begin(begin(EMPTY, 'main'), 'inner', 0, 'shell', 'agent-1'), 5)
  expect(running(ended)).toEqual(['inner'])
  expect(ended.entries[0]?.status).toBe('stop')
  expect(ended.faults).toBe(0)
})

test('先に拒否で閉じた行は、あとの失敗で上書きも二重計上もされない', () => {
  const b = finish(finish(begin(EMPTY, 'x'), 'x', 'deny', 1), 'x', 'err', 2)
  expect(rowsOf(b, 1)[0]?.status).toBe('deny')
  expect(b.faults).toBe(1)
})

describe('表記', () => {
  const models: [string, string][] = [
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-sonnet-4-20250514', 'Sonnet 4'],
    ['us.anthropic.claude-opus-5-5-v1[1m]', 'Opus 5.5'],
    ['my-model', 'my-model'],
  ]
  for (const [id, name] of models) test(`${id} → ${name}`, () => expect(shortModel(id)).toBe(name))

  const spans: [number, string][] = [[999, ''], [1000, '1s'], [59_999, '59s'], [60_000, '1m00s'], [125_000, '2m05s'], [3_720_000, '1h02m']]
  for (const [ms, text] of spans) test(`${ms}ms → "${text}"`, () => expect(duration(ms)).toBe(text))

  // 設計の判断: 使い始めたら空に見せず、使い切るまで満杯に見せない
  const gauges: [number, number][] = [[0, 0], [1, 1], [50, 5], [99, 9], [100, 10]]
  for (const [percent, full] of gauges) {
    test(`${percent}% は ${full} 目盛り`, () => {
      expect(gauge(percent)).toBe('▰'.repeat(full) + '▱'.repeat(10 - full))
    })
  }
})
