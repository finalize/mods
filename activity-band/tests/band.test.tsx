// フックを通した動き。イベントの順は、2026-12-12 に Claude Code 2.1.346 の `claude -p` で記録したもの:
//   成功: PreToolUse → tool.check(allow) → PostToolUse、組の終わりに PostToolBatch
//   失敗: PostToolUse の代わりに PostToolUseFailure
//   権限で拒否: tool.check(deny) → PostToolBatch（成功も失敗も来ない）
//   人の許可が要る: tool.check(ask) → session.state(waiting, permission prompt)
//   Agent: tool.check → agent.spawn → 中の呼び出し（agentId 付き）→ turn.complete(agentId) → PostToolUse
//   自分の裏の作業を待つ Agent: turn.complete(agentId)（一覧では waiting）→ agent.spawn(resume、tool_use_id は空) → turn.complete(agentId)（completed）
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const SITE = {
  plugin: 'activity-band',
  component: 'AbovePrompt',
  requestId: 'band',
  surface: 'terminal',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 75,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

type Limits = { kind: string; percentUsed: number; resetsAt?: string }[]
type World = { percent?: number; limits?: Limits; decision?: 'allow' | 'deny' | 'ask'; liveAgents?: string[]; agentStatus?: 'running' | 'waiting'; canMask?: boolean; isStuck?: boolean; isRefusedByHook?: boolean }

/** プラグインの下に置くエンジンの代わり。`world` は途中で変えてよい */
function engine(on: On, world: World = {}) {
  const clock = mock.clock(on)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, ...(world.percent === undefined ? {} : { percent: world.percent }) }, rateLimits: world.limits ?? [] } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.redact', (_, e) => {
    if (world.canMask === false) throw new Error('伏せられない')
    return { value: e.text.replace(/sk-\w{20}/g, '[REDACTED]') }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: (world.liveAgents ?? []).map(id => ({ id, status: world.agentStatus ?? 'running' })) as never }))
  on('agent.spawn', () => ({ model: 'm', agentId: 'sub' }))
  on('tool.check', () => ({ decision: world.decision ?? 'allow', reason: '規則' }))
  on('tool.call', () => ({ result: {} }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.PreToolUse', () => (world.isRefusedByHook ? { deny: 'だめ' } : {}))
  on('classic.PostToolUse', () => ({}))
  on('classic.PostCompact', () => ({}))
  if (world.isStuck) on('state.set', () => new Promise(() => {}))
  return clock
}

// 本物の伏せ字と同じく、決まった長さのそろった形だけを見つける
const TOKEN = `sk-${'x'.repeat(20)}`

const base = { session_id: 's', transcript_path: '/t', cwd: '/' }

const check = ($: Engine, id: string, tool: string, input: object, agentId?: string) =>
  $.tool.check({ tool, input, tool_use_id: id, ...(agentId === undefined ? {} : { agentId }) } as never)

const done = ($: Engine, id: string, tool = 'Bash', ms?: number) =>
  $.classic.PostToolUse({ ...base, tool_name: tool, tool_input: {}, tool_response: {}, tool_use_id: id, ...(ms === undefined ? {} : { duration_ms: ms }) } as never)

const turnEnd = ($: Engine, agentId?: string) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...(agentId === undefined ? {} : { agentId }) })

/**
 * 帯に出ている行を上から。色分けのための入れ子の Text は、親の行に含まれるので除く。
 * 項目の間の空白は1つに詰め、行頭の字下げだけ残す。既定は作業中の帯
 */
async function lines($: Engine, props: object = {}, surface: 'terminal' | 'desktop' | 'vscode' | 'mobile' = 'terminal'): Promise<string[]> {
  const ui = await $.ui.mount({ ...SITE, surface, props: { ...SITE.props, isWorking: true, ...props } })
  const rows: string[] = []
  for (const { text } of await ui.findAll({ type: 'Text' })) if (!rows.at(-1)?.includes(text)) rows.push(text)
  await ui.unmount()
  return rows.map(text => text.replace(/(\S) {2,}/g, '$1 ').trimEnd())
}

const IDLE = { isWorking: false }

test('呼び出しが、どの画面でも種類と説明つきで出る', async ($, on) => {
  const clock = engine(on, { percent: 32 })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($, 'a', 'Bash', { command: 'make test', description: 'テストを実行' })
  await clock.settle()
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    expect(await lines($, {}, surface)).toEqual(['● 実行中 1 ▰▰▰▱▱▱▱▱▱▱ 32% Opus 5.5 シェル 1', '  ● シェル テストを実行'])
  }
})

test('実行中は経過時間が毎秒進み、終わるとエンジンが測った実行時間になる', async ($, on) => {
  const clock = engine(on)
  const ui = await $.ui.mount({ ...SITE, props: { ...SITE.props, isWorking: true } })
  const row = async () => (await ui.find({ type: 'Text', text: /^ .*長い作業/ }))?.text.replace(/(\S) {2,}/g, '$1 ')
  await check($, 'a', 'Bash', { description: '長い作業' })
  await clock.advance(2000)
  expect(await row()).toBe('  ● シェル 長い作業 2s')
  await clock.advance(1000)
  expect(await row()).toBe('  ● シェル 長い作業 3s')
  await done($, 'a', 'Bash', 1200)
  await clock.settle()
  expect(await row()).toBe('  · シェル 長い作業 1s')
  await ui.unmount()
})

// 設計の判断: 何も動いていない間は描き直さない
test('時計は、実行中の行がある間だけ動く', async ($, on) => {
  const clock = engine(on)
  let ticks = 0
  on('state.set', ($, e, next) => {
    if (e.key === 'now') ticks++
    return next(e)
  })
  await clock.advance(5000)
  expect(ticks).toBe(0)
  await check($, 'a', 'Bash', { description: '作業' })
  await check($, 'b', 'Bash', { description: '並行する作業' })
  await clock.advance(3000)
  expect(ticks).toBe(3)
  await done($, 'a')
  await done($, 'b')
  await clock.advance(5000)
  expect(ticks).toBe(3)
})

// 設計の判断: どの呼び出しが待っているかは知らされないので、推測せず、1行目だけで知らせる
test('人の許可を待つ間は、1行目に待ちと出し、答えが済むと実行中に戻る', async ($, on) => {
  const clock = engine(on, { decision: 'ask' })
  await check($, 'a', 'Bash', { description: 'push する' })
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(await lines($)).toEqual(['● 実行中 1 シェル 1', '  ● シェル push する'])
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.settle()
  expect(await lines($)).toEqual(['⏸ 許可待ち シェル 1', '  ● シェル push する'])
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(await lines($)).toEqual(['● 実行中 1 シェル 1', '  ● シェル push する'])
})

test('畳まれた帯は、毎秒描き直さない', async ($, on) => {
  const clock = engine(on)
  const reads: string[] = []
  on('state.get', ($, e, next) => {
    reads.push(e.key)
    return next(e)
  })
  await check($, 'a', 'Bash', { description: '作業' })
  await clock.settle()
  reads.length = 0
  await lines($, { isCollapsed: true })
  expect(reads).toEqual(['board'])
  await lines($)
  expect(reads).toEqual(['board', 'board', 'now'])
})

test('戻るまで1秒を切った枠に、空の「あと」を出さない', async ($, on) => {
  const clock = engine(on, { limits: [{ kind: 'five_hour', percentUsed: 97, resetsAt: '1970-01-01T00:00:00.500Z' }] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中 使用 5時間 97% Opus 5.5'])
})

test('許可以外の入力を待つ間は、入力待ちと出す', async ($, on) => {
  const clock = engine(on)
  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['⏸ 入力待ち'])
})

test('待機中は1行に畳む。裏で動くエージェントがあれば畳まない', async ($, on) => {
  const clock = engine(on, { liveAgents: ['sub'] })
  await check($, 'a', 'Bash', { description: '作業' })
  await done($, 'a')
  await clock.settle()
  expect((await lines($)).length).toBe(2)
  expect(await lines($, IDLE)).toEqual(['○ 待機中 シェル 1'])
  await check($, 'b', 'Agent', { description: '裏の調べもの' })
  await $.agent.spawn({ tool_use_id: 'b', prompt: 'p', description: '裏の調べもの', subagentType: 'Explore' } as never)
  await turnEnd($)
  await clock.settle()
  expect((await lines($, IDLE)).slice(1)).toEqual(['  ● エージェント 裏の調べもの'])
})

// 設計の判断: 隣のコンテキスト使用率や /usage と同じ、使った割合の向きにそろえる
test('利用上限は使った割合で出す。多く使った枠には戻るまでの時間を添え、戻る時刻を過ぎた枠は出さない', async ($, on) => {
  const world: World = { limits: [{ kind: 'five_hour', percentUsed: 41, resetsAt: '1970-01-01T01:00:00Z' }, { kind: 'seven_day', percentUsed: 92, resetsAt: '1970-01-03T00:00:00Z' }] }
  const clock = engine(on, world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中 使用 5時間 41% · 週 92%（あと2d00h） Opus 5.5'])
  await clock.advance(3_600_000)
  expect(await lines($, IDLE)).toEqual(['○ 待機中 使用 週 92%（あと1d23h） Opus 5.5'])
})

test('権限で拒否された呼び出しは拒否の印になり、判定はそのまま返る', async ($, on) => {
  const clock = engine(on, { decision: 'deny' })
  expect(await check($, 'a', 'Write', { file_path: '/x/y/z.ts' })).toEqual({ decision: 'deny', reason: '規則' })
  await clock.settle()
  expect(await lines($)).toEqual(['◌ 考え中 ✕ 1 ファイル 1', '  ⊘ ファイル Write y/z.ts'])
})

test('設定のフックが拒否した呼び出しも拒否の印になる', async ($, on) => {
  const clock = engine(on, { isRefusedByHook: true })
  await $.tool.call({ tool: 'Bash', command: 'ls', description: '一覧', tool_use_id: 'a' })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ⊘ シェル 一覧')
})

test('サブエージェントの作業は親の下に入り、それぞれ自分の終わりで閉じる', async ($, on) => {
  const clock = engine(on, { liveAgents: ['sub'] })
  await check($, 'a', 'Agent', { description: '調べもの', prompt: 'p' })
  await $.agent.spawn({ tool_use_id: 'a', prompt: 'p', description: '調べもの', subagentType: 'Explore' } as never)
  await done($, 'a', 'Agent')
  await check($, 'b', 'Bash', { description: '中の作業' }, 'sub')
  await turnEnd($)
  await clock.settle()
  expect((await lines($)).slice(1)).toEqual(['  ● エージェント 調べもの', '    ↳ ● シェル 中の作業'])
  await done($, 'b')
  await turnEnd($, 'sub')
  await clock.settle()
  expect((await lines($)).slice(1)).toEqual(['  · エージェント 調べもの'])
})

// 待機に入ったエージェントの行が消え、再開で2件に数えていた（2026-12-12 に実際の画面で発見）
test('自分の裏の作業を待つエージェントは実行中のまま残り、再開しても数え直さない', async ($, on) => {
  const world: World = { liveAgents: ['sub'], agentStatus: 'waiting' }
  const clock = engine(on, world)
  await check($, 'a', 'Agent', { description: '裏の係', prompt: 'p' })
  await $.agent.spawn({ tool_use_id: 'a', prompt: 'p', description: '裏の係', subagentType: 'Explore' } as never)
  await done($, 'a', 'Agent')
  await turnEnd($, 'sub')
  await turnEnd($)
  await clock.settle()
  const still = ['● 実行中 1 Opus 5.5 エージェント 1', '  ● エージェント 裏の係']
  expect(await lines($, IDLE)).toEqual(still)
  await $.agent.spawn({ tool_use_id: '', prompt: '終わった', description: '裏の係', subagentType: 'Explore', resume: { agentId: 'sub' } } as never)
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(still)
  world.liveAgents = []
  await turnEnd($, 'sub')
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中 Opus 5.5 エージェント 1'])
})

test('終わったエージェントを再開すると、行は戻るが数えない', async ($, on) => {
  const clock = engine(on)
  await $.agent.spawn({ tool_use_id: '', prompt: '続き', description: '裏の係', subagentType: 'Explore', resume: { agentId: 'sub' } } as never)
  await clock.settle()
  expect(await lines($)).toEqual(['● 実行中 1', '  ● エージェント 裏の係'])
})

test('報告を渡すための内部のツールは出さない', async ($, on) => {
  const clock = engine(on)
  await check($, 'a', 'SubagentHandback', {}, 'sub')
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中'])
})

test('説明文に混ざった認証情報は伏せ、伏せられないときは説明文を出さない', async ($, on) => {
  const world: World = {}
  const clock = engine(on, world)
  await check($, 'a', 'Bash', { description: `${TOKEN} を探す` })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ● シェル [REDACTED] を探す')
  world.canMask = false
  await check($, 'b', 'Bash', { description: `${TOKEN} をまた探す` })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ● シェル Bash')
})

// 先に切り詰めると、途中で切れたトークンが伏せ字をすり抜けて画面と $.state に残る（2026-12-12 のレビューで発見）
test('表示の切れ目にまたがる認証情報も伏せる', async ($, on) => {
  const clock = engine(on)
  await check($, 'a', 'Bash', { description: `${'あ'.repeat(90)}${TOKEN}` })
  await clock.settle()
  expect((await lines($))[1]).toBe(`  ● シェル ${'あ'.repeat(90)}[REDACTED]`)
})

test('どのツールのラベルも100文字に収まる', async ($, on) => {
  const clock = engine(on)
  const long = 'a'.repeat(5000)
  for (const [tool, input] of [['WebFetch', { url: `https://${long}/` }], ['Read', { file_path: `/${long}` }], ['Bash', { command: long }], [`mcp__x__${long}`, {}]] as const) {
    await check($, tool, tool, input)
    await clock.settle()
    const label = /^ {2}● \S+ (.*)$/.exec((await lines($))[1] ?? '')?.[1] ?? ''
    expect([...label].length).toBe(100)
  }
})

// 設計の判断: 表示のための処理が滞っても、ツールの判定は待たせない
test('board への書き込みが返ってこなくても、判定はすぐ返る', async ($, on) => {
  engine(on, { isStuck: true })
  expect(await check($, 'a', 'Bash', { command: 'ls' })).toEqual({ decision: 'allow', reason: '規則' })
})

test('圧縮の後、使用率が分からない間は前の値を残さない', async ($, on) => {
  const world: World = { percent: 82 }
  const clock = engine(on, world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中 ▰▰▰▰▰▰▰▰▱▱ 82% Opus 5.5'])
  delete world.percent
  await $.classic.PostCompact({ ...base, trigger: 'manual', compact_summary: '' } as never)
  await clock.settle()
  expect(await lines($, IDLE)).toEqual(['○ 待機中 Opus 5.5'])
})

test('アンケートが出ている間と、場所が無いときは何も描かない', async ($, on) => {
  engine(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>● engine の行</Text>
  })
  expect(await lines($, { hasSurvey: true })).toEqual(['● engine の行'])
  expect(await lines($, { maxRows: 0 })).toEqual(['● engine の行'])
})

test('場所が狭ければ、要約を残して行を減らす', async ($, on) => {
  const clock = engine(on)
  for (const name of ['甲', '乙', '丙', '丁']) await check($, name, 'Bash', { description: name })
  await clock.settle()
  expect((await lines($, { maxRows: 3 })).slice(1)).toEqual(['  ● シェル 丁', '  ● シェル 丙'])
})
