import { describe, expect, test } from 'claude-code/testing'

import { EMPTY, KEEP, agentEnded, agentsChecked, batchEnded, classify, clean, duration, finish, gauge, limitsFrom, resumed, rowsOf, shortModel, spawned, start, turnEnded, warnOf } from '../hooks/board'
import type { Board, Station } from '../types'

const begin = (b: Board, id: string, at = 0, station: Station = 'shell', by?: string): Board =>
  start(b, { id, station, label: id, startedAt: at, ...(by === undefined ? {} : { by }) })

/** 出る行を上から。子は深さの分だけ `>` を付ける */
const ids = (b: Board, max?: number): string[] => rowsOf(b, max).map(r => '>'.repeat(r.depth) + r.entry.id)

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

describe('出す行', () => {
  const done = (b: Board, id: string): Board => finish(begin(b, id), id, 'ok', 1)
  const agent = (b: Board, id: string, by?: string): Board => spawned(begin(b, id, 0, 'agent', by), `${id}!`, id, id, 0)

  test('実行中が先、それぞれ新しい順', () => {
    expect(ids(done(done(begin(EMPTY, 'long'), 'a'), 'b'))).toEqual(['long', 'b', 'a'])
  })

  // 設計の判断: 帯の高さが動くと読みにくいので、終わった行は3行目までしか使わない。実行中が多いときだけ5行まで伸びる
  test('終わった行を足すのは3行まで、実行中は5行まで', () => {
    let b = EMPTY
    for (const id of ['a', 'b', 'c', 'd']) b = done(b, id)
    expect(ids(b)).toEqual(['d', 'c', 'b'])
    for (const id of ['1', '2', '3', '4']) b = begin(b, id)
    expect(ids(b)).toEqual(['4', '3', '2', '1'])
    for (const id of ['5', '6']) b = begin(b, id)
    expect(ids(b)).toEqual(['6', '5', '4', '3', '2'])
    expect(ids(b, 2)).toEqual(['6', '5'])
  })

  test('サブエージェントの作業は、起動した行のすぐ下に入る。孫も同じ', () => {
    let b = agent(agent(EMPTY, 'A'), 'B')
    b = begin(b, 'a1', 0, 'shell', 'A!')
    b = begin(b, 'b1', 0, 'shell', 'B!')
    expect(ids(b)).toEqual(['B', '>b1', 'A', '>a1'])
    expect(ids(begin(agent(agent(EMPTY, 'A'), 'C', 'A!'), 'c1', 0, 'shell', 'C!'))).toEqual(['A', '>C', '>>c1'])
  })

  test('動いているエージェントの下には、実行中の作業か、無ければ最後の作業だけを出す', () => {
    let b = agent(EMPTY, 'A')
    for (const id of ['x', 'y']) b = finish(begin(b, id, 0, 'shell', 'A!'), id, 'ok', 1)
    expect(ids(b)).toEqual(['A', '>y'])
    expect(ids(begin(b, 'z', 0, 'shell', 'A!'))).toEqual(['A', '>z'])
  })

  test('終わったエージェントの下には何も出さない', () => {
    const b = finish(begin(agent(EMPTY, 'A'), 'x', 0, 'shell', 'A!'), 'x', 'ok', 1)
    expect(ids(agentEnded(b, 'A!', 'ok', 2))).toEqual(['A'])
  })

  test('起動した行の無いエージェント（ワークフローなど）の作業も出る', () => {
    expect(ids(begin(EMPTY, 'w', 0, 'shell', 'flow!'))).toEqual(['w'])
  })

  // 終わった親に隠れて、数には入るのに行が出なかった（2026-12-12 のレビューで発見）
  test('親が先に終わっても、動き続ける子は出る', () => {
    const b = agent(agent(EMPTY, 'A'), 'C', 'A!')
    expect(ids(agentEnded(b, 'A!', 'err', 2))).toEqual(['C', 'A'])
  })

  // 終わった作業に押し出されて、動いているエージェントが隠れた（2026-12-12 のレビューで発見）
  test('場所が足りないときは、終わった作業より実行中の行を出す', () => {
    let b = EMPTY
    for (const id of ['A', 'B', 'C']) b = finish(begin(agent(b, id), `${id}1`, 0, 'shell', `${id}!`), `${id}1`, 'ok', 1)
    expect(ids(b, 3)).toEqual(['C', 'B', 'A'])
    expect(ids(agent(EMPTY, 'A'), 3)).toEqual(['A'])
  })
})

describe('覚えておく行数', () => {
  test('1件ずつ終わったとき: 完了した行は新しい30件、実行中の行は落とさない', () => {
    let b = begin(EMPTY, 'long')
    for (let i = 0; i < 100; i++) b = finish(begin(b, `n${i}`), `n${i}`, 'ok', 1)
    expect(b.entries.length).toBe(KEEP + 1)
    expect(ids(b).slice(0, 2)).toEqual(['long', 'n99'])
    expect(b.counts.shell).toBe(101)
  })

  test('まとめて終わったとき: 同じ上限に収まる', () => {
    let b = EMPTY
    for (let i = 0; i < 100; i++) b = begin(b, `n${i}`)
    expect(batchEnded(b, new Set(b.entries.map(e => e.id)), 1).entries.length).toBe(KEEP)
  })
})

describe('サブエージェント', () => {
  // 起動にかかった短い時間が残り、終わっても所要時間が出なかった（2026-12-12 に実際の画面で発見）
  test('裏で動いたエージェントの所要時間は、起動にかかった時間ではない', () => {
    const b = agentEnded(spawned(finish(begin(EMPTY, 'A', 0, 'agent'), 'A', 'ok', 4, 4), 'A!', 'A', 'A', 5), 'A!', 'ok', 20_000)
    expect(b.entries[0]).toMatchObject({ status: 'ok', startedAt: 0, endedAt: 20_000 })
    expect(b.entries[0]?.took).toBe(undefined)
  })

  // エージェントの行だけを閉じ、中の作業が実行中のまま残って時計が止まらなかった（2026-12-12 のレビューで発見）
  test('一覧から消えたエージェントは、終わりの知らせが無くても中の作業ごと閉じる', () => {
    let b = spawned(begin(EMPTY, 'A', 0, 'agent'), 'A!', 'A', 'A', 0)
    b = begin(begin(b, 'inner', 0, 'shell', 'A!'), 'flow', 0, 'shell', 'workflow!')
    expect(running(agentsChecked(b, new Set(['A!']), 1, 1))).toEqual(['A', 'inner'])
    expect(running(agentsChecked(b, new Set(), 1, 1))).toEqual([])
  })

  test('待機から再開しても、経過時間は最初の起動から数え続ける', () => {
    const b = resumed(spawned(begin(EMPTY, 'A', 5, 'agent'), 'A!', 'A', 'A', 6), 'A!', 'A', 90_000)
    expect(b.entries.map(e => [e.id, e.status, e.startedAt])).toEqual([['A', 'run', 5]])
  })

  const launched = spawned(begin(EMPTY, 'tool-1', 0, 'agent'), 'agent-1', 'tool-1', '調べる', 1)

  test('Agent ツールの行に結びつき、二重に数えない', () => {
    expect(ids(launched)).toEqual(['tool-1'])
    expect(launched.counts.agent).toBe(1)
  })

  test('ツールが先に返っても、エージェントが終わるまで実行中', () => {
    const returned = turnEnded(batchEnded(finish(launched, 'tool-1', 'ok', 2), new Set(['tool-1']), 2))
    expect(running(returned)).toEqual(['tool-1'])
    expect(agentEnded(returned, 'agent-1', 'ok', 9).entries[0]).toMatchObject({ status: 'ok', endedAt: 9 })
  })

  // 2026-12-12 に実物で見た順。バックグラウンドの起動では、ツールの完了が起動の記録より先に届き、行が2つになっていた
  test('ツールの完了が先に届いても、同じ1行が実行中に戻る', () => {
    const b = spawned(finish(begin(EMPTY, 'tool-1', 0, 'agent'), 'tool-1', 'ok', 1), 'agent-1', 'tool-1', '調べる', 2)
    expect(b.entries).toEqual([{ id: 'tool-1', station: 'agent', label: 'tool-1', startedAt: 0, status: 'run', runs: 'agent-1' }])
    expect(b.counts.agent).toBe(1)
  })

  test('ツール呼び出しの無い起動（/subtask など）は、自分の行を持つ', () => {
    const b = spawned(EMPTY, 'fork-1', '', '別件', 1)
    expect(b.entries[0]).toMatchObject({ label: '別件', station: 'agent', status: 'run' })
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

// 設計の判断: 待機中は1行に畳むので、終わった行は次のターンに持ち越さない
test('ターンの終わりに、返らなかった本体の呼び出しと終わった行を片付け、動き続けるものだけ残す', () => {
  let b = spawned(begin(EMPTY, 'A', 0, 'agent'), 'A!', 'A', 'A', 0)
  b = finish(begin(b, 'done'), 'done', 'err', 1)
  b = begin(begin(b, 'cut'), 'inner', 0, 'shell', 'A!')
  b = finish(begin(b, 'inner-done', 0, 'shell', 'A!'), 'inner-done', 'ok', 1)
  b = agentEnded(spawned(begin(b, 'B', 0, 'agent'), 'B!', 'B', 'B', 0), 'B!', 'ok', 1)
  const ended = turnEnded(b)
  expect(ended.entries.map(e => e.id)).toEqual(['A', 'inner'])
  expect(ended.counts).toEqual({ agent: 2, shell: 4 })
  expect(ended.faults).toBe(1)
})

test('先に拒否で閉じた行は、あとの失敗で上書きも二重計上もされない', () => {
  const b = finish(finish(begin(EMPTY, 'x'), 'x', 'deny', 1), 'x', 'err', 2)
  expect(b.entries[0]?.status).toBe('deny')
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

  const spans: [number, string][] = [[999, ''], [1000, '1s'], [59_999, '59s'], [60_000, '1m00s'], [125_000, '2m05s'], [3_720_000, '1h02m'], [183_600_000, '2d03h']]
  for (const [ms, text] of spans) test(`${ms}ms → "${text}"`, () => expect(duration(ms)).toBe(text))

  // 設計の判断: 使い始めたら空に見せず、使い切るまで満杯に見せない
  const gauges: [number, number][] = [[0, 0], [1, 1], [50, 5], [99, 9], [100, 10]]
  for (const [percent, full] of gauges) {
    test(`${percent}% は ${full} 目盛り`, () => {
      expect(gauge(percent)).toBe('▰'.repeat(full) + '▱'.repeat(10 - full))
    })
  }

  const warnings: [number, string | undefined][] = [[69.9, undefined], [70, 'warning'], [89.9, 'warning'], [90, 'error']]
  for (const [used, color] of warnings) test(`使用 ${used}% の注意の色は ${color ?? 'なし'}`, () => expect(warnOf(used)).toBe(color))
})

describe('利用上限', () => {
  test('知っている枠だけを、5時間・週・金額の順で持つ', () => {
    const limits = limitsFrom([
      { kind: 'seven_day', percentUsed: 12, resetsAt: '2026-12-14T00:00:00Z' },
      { kind: 'something_new', percentUsed: 1 },
      { kind: 'five_hour', percentUsed: 40.5, resetsAt: 'こわれた日時' },
    ])
    expect(limits).toEqual([{ kind: 'five_hour', used: 40.5 }, { kind: 'seven_day', used: 12, resetsAt: Date.UTC(2026, 11, 14) }])
  })
})
