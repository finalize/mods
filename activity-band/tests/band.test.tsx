// フックを通した動き。イベントの順は、2026-12-12 に Claude Code 2.1.346 の `claude -p` で記録したもの:
//   成功: PreToolUse → tool.check(allow) → PostToolUse、組の終わりに PostToolBatch
//   失敗: PostToolUse の代わりに PostToolUseFailure
//   権限で拒否: tool.check(deny) → PostToolBatch（成功も失敗も来ない）
//   Agent: tool.check → agent.spawn → 中の呼び出し（agentId 付き）→ turn.complete(agentId) → PostToolUse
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

type World = { percent?: number; decision?: 'allow' | 'deny'; liveAgents?: string[]; canMask?: boolean; isStuck?: boolean; isRefusedByHook?: boolean }

/** プラグインの下に置くエンジンの代わり。`world` は途中で変えてよい */
function engine(on: On, world: World = {}) {
  const clock = mock.clock(on)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000, ...(world.percent === undefined ? {} : { percent: world.percent }) }, rateLimits: [] } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.redact', (_, e) => {
    if (world.canMask === false) throw new Error('伏せられない')
    return { value: e.text.replace(/sk-\w{20}/g, '[REDACTED]') }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: (world.liveAgents ?? []).map(id => ({ id, status: 'running' })) as never }))
  on('agent.spawn', () => ({ model: 'm', agentId: 'sub' }))
  on('tool.check', () => ({ decision: world.decision ?? 'allow', reason: '規則' }))
  on('tool.call', () => ({ result: {} }))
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

const done = ($: Engine, id: string, tool = 'Bash') =>
  $.classic.PostToolUse({ ...base, tool_name: tool, tool_input: {}, tool_response: {}, tool_use_id: id } as never)

const turnEnd = ($: Engine, agentId?: string) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...(agentId === undefined ? {} : { agentId }) })

/** 帯に出ている行を上から。色分けのための入れ子の Text は、親の行に含まれるので除く */
async function lines($: Engine, props: object = {}, surface: 'terminal' | 'desktop' | 'vscode' | 'mobile' = 'terminal'): Promise<string[]> {
  const ui = await $.ui.mount({ ...SITE, surface, props: { ...SITE.props, ...props } })
  const rows: string[] = []
  for (const { text } of await ui.findAll({ type: 'Text' })) if (!rows.at(-1)?.includes(text)) rows.push(text)
  await ui.unmount()
  return rows
}

test('呼び出しが、どの画面でも実行中から完了へ、所要時間つきで出る', async ($, on) => {
  const clock = engine(on, { percent: 32 })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($, 'a', 'Bash', { command: 'make test', description: 'テストを実行' })
  await clock.settle()
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    expect(await lines($, {}, surface)).toEqual(['● 実行中 1  ▰▰▰▱▱▱▱▱▱▱ 32%  Opus 5.5  シェル 1', '  ● シェル  テストを実行'])
  }
  await clock.advance(3000)
  await done($, 'a')
  await clock.settle()
  expect(await lines($)).toEqual(['○ 待機中  ▰▰▰▱▱▱▱▱▱▱ 32%  Opus 5.5  シェル 1', '  · シェル  テストを実行  3s'])
})

test('開いたままの帯が、出来事のたびに自分で描き直される', async ($, on) => {
  const clock = engine(on)
  const ui = await $.ui.mount(SITE)
  await check($, 'a', 'Bash', { description: '後から来た' })
  await clock.settle()
  expect((await ui.find({ type: 'Text', text: /後から来た/ }))?.text).toBe('  ● シェル  後から来た')
  await ui.unmount()
})

test('権限で拒否された呼び出しは拒否の印になり、判定はそのまま返る', async ($, on) => {
  const clock = engine(on, { decision: 'deny' })
  expect(await check($, 'a', 'Write', { file_path: '/x/y/z.ts' })).toEqual({ decision: 'deny', reason: '規則' })
  await clock.settle()
  expect(await lines($)).toEqual(['○ 待機中  ファイル 1  ✕ 1', '  ⊘ ファイル  Write y/z.ts'])
})

test('設定のフックが拒否した呼び出しも拒否の印になる', async ($, on) => {
  const clock = engine(on, { isRefusedByHook: true })
  await $.tool.call({ tool: 'Bash', command: 'ls', description: '一覧', tool_use_id: 'a' })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ⊘ シェル  一覧')
})

test('サブエージェントの行と中の呼び出しは、それぞれ自分の終わりで閉じる', async ($, on) => {
  const clock = engine(on, { liveAgents: ['sub'] })
  await check($, 'a', 'Agent', { description: '調べもの', prompt: 'p' })
  await $.agent.spawn({ tool_use_id: 'a', prompt: 'p', description: '調べもの', subagentType: 'Explore' } as never)
  await done($, 'a', 'Agent')
  await check($, 'b', 'Bash', { description: '中の作業' }, 'sub')
  await turnEnd($)
  await clock.settle()
  expect((await lines($)).slice(1)).toEqual(['  ↳ ● シェル  中の作業', '  ● エージェント  調べもの'])
  await done($, 'b')
  await turnEnd($, 'sub')
  await clock.settle()
  expect((await lines($)).slice(1)).toEqual(['  ↳ · シェル  中の作業', '  · エージェント  調べもの'])
})

test('報告を渡すための内部のツールは出さない', async ($, on) => {
  const clock = engine(on)
  await check($, 'a', 'SubagentHandback', {}, 'sub')
  await clock.settle()
  expect(await lines($)).toEqual(['○ 待機中'])
})

test('説明文に混ざった認証情報は伏せ、伏せられないときは説明文を出さない', async ($, on) => {
  const world: World = {}
  const clock = engine(on, world)
  await check($, 'a', 'Bash', { description: `${TOKEN} を探す` })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ● シェル  [REDACTED] を探す')
  world.canMask = false
  await check($, 'b', 'Bash', { description: `${TOKEN} をまた探す` })
  await clock.settle()
  expect((await lines($))[1]).toBe('  ● シェル  Bash')
})

// 先に切り詰めると、途中で切れたトークンが伏せ字をすり抜けて画面と $.state に残る（2026-12-12 のレビューで発見）
test('表示の切れ目にまたがる認証情報も伏せる', async ($, on) => {
  const clock = engine(on)
  await check($, 'a', 'Bash', { description: `${'あ'.repeat(90)}${TOKEN}` })
  await clock.settle()
  expect((await lines($))[1]).toBe(`  ● シェル  ${'あ'.repeat(90)}[REDACTED]`)
})

test('どのツールのラベルも100文字に収まる', async ($, on) => {
  const clock = engine(on)
  const long = 'a'.repeat(5000)
  for (const [tool, input] of [['WebFetch', { url: `https://${long}/` }], ['Read', { file_path: `/${long}` }], ['Bash', { command: long }], [`mcp__x__${long}`, {}]] as const) {
    await check($, tool, tool, input)
    await clock.settle()
    const label = (await lines($))[1]?.split('  ').at(-1) ?? ''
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
  expect((await lines($))[0]).toContain('82%')
  delete world.percent
  await $.classic.PostCompact({ ...base, trigger: 'manual', compact_summary: '' } as never)
  await clock.settle()
  expect((await lines($))[0]).toBe('○ 待機中  Opus 5.5')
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

test('要約を含めて4行まで、場所が狭ければそれに合わせる', async ($, on) => {
  const clock = engine(on)
  for (const name of ['甲', '乙', '丙', '丁']) {
    await check($, name, 'Bash', { description: name })
    await done($, name)
  }
  await clock.settle()
  expect((await lines($)).slice(1)).toEqual(['  · シェル  丁', '  · シェル  丙', '  · シェル  乙'])
  expect((await lines($, { maxRows: 2 })).slice(1)).toEqual(['  · シェル  丁'])
})
