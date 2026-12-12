// イベントを見て board に書き、入力欄の真上に描く。
//
// ツールやモデルの流れには手を出さない
// - `tool.call` と `tool.run` には登録しない。通すだけのフックでも、WebFetch と WebSearch のバックグラウンド移行や
//   出力の逐次表示が止まる（API の `tool.run` の説明）。代わりに `tool.check` と classic のイベントで見る
// - どのフックも受け取った答えをそのまま返し、board への書き込みを待たない（`later`）
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionState, Timer } from 'claude-code'

import type { Board, Limit, Status, Waiting } from '../types'
import {
  EMPTY,
  MOST,
  STATIONS,
  agentEnded,
  agentsChecked,
  batchEnded,
  classify,
  clean,
  duration,
  finish,
  gauge,
  limitsFrom,
  resumed,
  rowsOf,
  runningCount,
  shortModel,
  spawned,
  start,
  turnEnded,
  warnOf,
} from './board'

/** `$.agent.list()` の状態のうち、まだ動いているもの */
const LIVE = new Set(['pending', 'running', 'waiting'])

/** サブエージェントが報告を渡すための内部のツール。仕事ではないので出さない */
const SILENT = new Set(['SubagentHandback'])

// Board の形を変えたら shape も変える（古い値を読まないため）
const board = atom({ plugin: 'activity-band', key: 'board' } as const, EMPTY, { shape: 'board-4' })
const now = atom({ plugin: 'activity-band', key: 'now' } as const, 0)

const MARK: Record<Status, { glyph: string; color?: string }> = {
  run: { glyph: '●', color: 'success' },
  ok: { glyph: '·' },
  err: { glyph: '✕', color: 'error' },
  deny: { glyph: '⊘', color: 'warning' },
  stop: { glyph: '–' },
}

const LIMIT_NAME: Record<Limit['kind'], string> = { five_hour: '5時間', seven_day: '週', spend_limit: '金額' }

let queue: Promise<unknown> = Promise.resolve()

/** 来た順に1つずつ行う。呼んだフックは待たず、失敗しても表示が欠けるだけにする */
function later(work: () => Promise<unknown>): void {
  queue = queue.then(work).catch(() => undefined)
}

let timer: Timer | undefined
let isTicking = false

/** 経過時間の時計を1つ進める。前の分が終わっていなければ飛ばす（滞ったときに溜めないため） */
async function tick($: EngineInterface): Promise<void> {
  if (isTicking) return
  isTicking = true
  try {
    const at = await $.clock.now()
    await update($, now, () => at)
  } catch {
    // 次の1秒でまた試す
  } finally {
    isTicking = false
  }
}

/** board を書き換え、実行中の行がある間だけ時計を動かす */
async function write($: EngineInterface, by: (b: Board, at: number) => Board): Promise<void> {
  const at = await $.clock.now()
  const isBusy = runningCount(await update($, board, b => by(b, at))) > 0
  if (isBusy && timer === undefined) timer = $.clock.every(1000, () => void tick($))
  if (!isBusy && timer !== undefined) {
    timer.cancel()
    timer = undefined
  }
}

function change($: EngineInterface, by: (b: Board, at: number) => Board): void {
  later(() => write($, by))
}

/** モデル名、コンテキスト使用率、利用上限を読み直す。圧縮の直後など、使用率が分からない間は消える */
function measure($: EngineInterface): void {
  later(async () => {
    const model = await $.session.model()
    const usage = await $.session.usage()
    await write($, b => ({ ...b, model, context: usage.context.percent, limits: limitsFrom(usage.rateLimits) }))
  })
}

/** 自分が起動した裏の作業を待っているエージェントか。一覧が読めなければ、終わったものとして扱う */
async function isParked($: EngineInterface, agentId: string): Promise<boolean> {
  try {
    return (await $.agent.list()).some(a => a.id === agentId && a.status === 'waiting')
  } catch {
    return false
  }
}

/** 何を待っているか。人の許可が要るものと、それ以外の入力を分ける */
function waitingOf(state: SessionState): Waiting | undefined {
  if (state.status !== 'waiting') return undefined
  return state.waitingFor === 'permission prompt' || state.waitingFor === 'sandbox request' || state.waitingFor === 'worker request' ? 'permission' : 'input'
}

function setWaiting($: EngineInterface, waiting: Waiting | undefined): void {
  change($, ({ waiting: _, ...b }) => (waiting === undefined ? b : { ...b, waiting }))
}

/** 認証情報らしい部分を伏せてから、出す長さに切る。伏せられたか確かめられないときは、説明文ごと出さない */
async function masked($: EngineInterface, label: string, instead: string): Promise<string> {
  try {
    return clean(await $.session.redact(label))
  } catch {
    return clean(instead)
  }
}

export const register: Register = on => {
  on('session.start', ($, e, next) => {
    // 読み直しで時計は止まっている。待ちが続いていれば `session.state` がもう一度届く
    setWaiting($, undefined)
    measure($)
    return next(e)
  })

  on('session.state', ($, e, next) => {
    setWaiting($, waitingOf(e))
    return next(e)
  })

  // 設定のフックが拒否した呼び出しは `tool.check` まで来ないので、ここで拒否の行を足す
  on('classic.PreToolUse', async ($, e, next) => {
    const decided = await next(e)
    const id = e.tool_use_id
    if (decided.deny !== undefined && id !== undefined) {
      const seen = classify(e.tool, e as unknown as Record<string, unknown>)
      later(async () => {
        const label = await masked($, seen.label, e.tool)
        await write($, (b, at) => finish(start(b, { ...seen, id, label, startedAt: at }), id, 'deny', at))
      })
    }
    return decided
  })

  on('tool.check', async ($, e, next) => {
    const id = e.tool_use_id
    // id の無いものは、実行を伴わない問い合わせ
    if (id === undefined || SILENT.has(e.tool)) return next(e)
    const seen = classify(e.tool, (e.input ?? {}) as Record<string, unknown>)
    later(async () => {
      const label = await masked($, seen.label, e.tool)
      await write($, (b, at) => start(b, { ...seen, id, label, startedAt: at, ...(e.agentId === undefined ? {} : { by: e.agentId }) }))
    })
    const verdict = await next(e)
    if (verdict.decision === 'deny') change($, (b, at) => finish(b, id, 'deny', at))
    return verdict
  })

  on('classic.PostToolUse', ($, e, next) => {
    change($, (b, at) => finish(b, e.tool_use_id, 'ok', at, e.duration_ms))
    return next(e)
  })

  on('classic.PostToolUseFailure', ($, e, next) => {
    change($, (b, at) => finish(b, e.tool_use_id, e.is_interrupt === true ? 'stop' : 'err', at, e.duration_ms))
    return next(e)
  })

  on('classic.PermissionDenied', ($, e, next) => {
    change($, (b, at) => finish(b, e.tool_use_id, 'deny', at))
    return next(e)
  })

  on('classic.PostToolBatch', ($, e, next) => {
    const ids = new Set(e.tool_calls.map(call => call.tool_use_id))
    change($, (b, at) => batchEnded(b, ids, at))
    if (e.agent_id === undefined) measure($)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const { agentId } = started
    // ワークフローのエージェントと別ペインの teammate は、終わりが届くとは限らないので行にしない
    if (agentId !== undefined && e.workflow === undefined && e.isTeammate !== true) {
      later(async () => {
        const label = await masked($, e.description, e.subagentType)
        await write($, (b, at) => (e.resume === undefined ? spawned(b, agentId, e.tool_use_id, label, at) : resumed(b, agentId, label, at)))
      })
    }
    return started
  })

  on('turn.complete', ($, e, next) => {
    const { agentId } = e
    if (agentId !== undefined) {
      later(async () => {
        // 自分の裏の作業を待つ間も、そのターンの終わりは届く。再開して終わるまで、行は実行中のままにする
        if (e.reason === 'answer' && (await isParked($, agentId))) return
        await write($, (b, at) => agentEnded(b, agentId, e.reason === 'answer' ? 'ok' : e.reason === 'aborted' ? 'stop' : 'err', at))
      })
      return next(e)
    }
    change($, turnEnded)
    later(async () => {
      const before = await $.clock.now()
      const live = new Set((await $.agent.list()).filter(a => LIVE.has(a.status)).map(a => a.id))
      await write($, (b, at) => agentsChecked(b, live, before, at))
    })
    measure($)
    return next(e)
  })

  on('classic.PostCompact', ($, e, next) => {
    measure($)
    return next(e)
  })

  on('classic.PostModelSwitch', ($, e, next) => {
    measure($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.maxRows < 1) return next(e)

    const b = await read($, board)
    const running = runningCount(b)
    const isActive = running > 0 || e.props.isWorking || b.waiting !== undefined
    const rows = isActive ? rowsOf(b, Math.min(MOST, e.props.maxRows - 1)) : []
    // 時計は、読んだ帯だけを毎秒描き直させる。要らないときは読まない
    const clock = !e.props.isCollapsed && rows.some(r => r.entry.status === 'run') ? await read($, now) : 0
    const today = (b.limits ?? []).length > 0 ? await $.clock.now() : 0
    const { Box, Text } = $.ui.resolve(e)

    const state =
      b.waiting === 'permission' ? '⏸ 許可待ち' : b.waiting === 'input' ? '⏸ 入力待ち' : running > 0 ? `● 実行中 ${running}` : e.props.isWorking ? '◌ 考え中' : '○ 待機中'
    const used = b.context
    // 戻る時刻を過ぎた枠は、次の応答が来るまで値が分からないので出さない
    const limits = (b.limits ?? []).filter(l => l.resetsAt === undefined || l.resetsAt > today)
    const counts = STATIONS.filter(([id]) => b.counts[id]).map(([id, name]) => `${name} ${b.counts[id]}`)

    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end" maxLines={1}>
          <Text color={b.waiting !== undefined ? 'warning' : isActive ? 'success' : 'inactive'}>{state}</Text>
          {used === undefined ? '' : '  '}
          {used === undefined ? '' : <Text color={warnOf(used) ?? 'suggestion'}>{`${gauge(used)} ${used}%`}</Text>}
          {limits.length === 0 ? '' : '  使用'}
          {limits.flatMap((l, i) => {
            const spent = `${LIMIT_NAME[l.kind]} ${Math.floor(l.used)}%`
            const wait = warnOf(l.used) === undefined || l.resetsAt === undefined ? '' : duration(l.resetsAt - today)
            const back = wait === '' ? '' : `（あと${wait}）`
            return [i === 0 ? ' ' : ' · ', <Text color={warnOf(l.used)}>{spent + back}</Text>]
          })}
          <Text color="error">{b.faults === 0 ? '' : `  ✕ ${b.faults}`}</Text>
          {b.model === undefined ? '' : `  ${shortModel(b.model)}`}
          <Text dimColor>{counts.length === 0 ? '' : `  ${counts.join(' · ')}`}</Text>
        </Text>
        {rows.map(({ entry, depth }) => {
          const mark = MARK[entry.status]
          const name = STATIONS.find(([id]) => id === entry.station)?.[1] ?? ''
          const took = duration(entry.status === 'run' ? clock - entry.startedAt : (entry.took ?? (entry.endedAt ?? 0) - entry.startedAt))
          return (
            <Text wrap="truncate-end" maxLines={1} dimColor={entry.status === 'ok' || entry.status === 'stop'}>
              {`  ${'  '.repeat(depth)}${entry.by === undefined ? '' : '↳ '}`}
              <Text color={mark.color}>{mark.glyph}</Text>
              {` ${name}  ${entry.label}${took === '' ? '' : `  ${took}`}`}
            </Text>
          )
        })}
      </Box>
    )
  })
}
