// イベントを見て board に書き、入力欄の真上に描く。
//
// ツールやモデルの流れには手を出さない
// - `tool.call` と `tool.run` には登録しない。通すだけのフックでも、WebFetch と WebSearch のバックグラウンド移行や
//   出力の逐次表示が止まる（API の `tool.run` の説明）。代わりに `tool.check` と classic のイベントで見る
// - どのフックも受け取った答えをそのまま返し、board への書き込みを待たない（`later`）
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board, Status } from '../types'
import {
  EMPTY,
  STATIONS,
  agentEnded,
  agentsChecked,
  batchEnded,
  classify,
  clean,
  duration,
  finish,
  gauge,
  rowsOf,
  runningCount,
  shortModel,
  spawned,
  start,
  turnEnded,
} from './board'

/** 要約の下に出す行数 */
const ROWS = 3

/** `$.agent.list()` の状態のうち、まだ動いているもの */
const LIVE = new Set(['pending', 'running', 'waiting'])

/** サブエージェントが報告を渡すための内部のツール。仕事ではないので出さない */
const SILENT = new Set(['SubagentHandback'])

// Board の形を変えたら shape も変える（古い値を読まないため）
const board = atom({ plugin: 'activity-band', key: 'board' } as const, EMPTY, { shape: 'board-2' })

const MARK: Record<Status, { glyph: string; color?: string }> = {
  run: { glyph: '●', color: 'success' },
  ok: { glyph: '·' },
  err: { glyph: '✕', color: 'error' },
  deny: { glyph: '⊘', color: 'warning' },
  stop: { glyph: '–' },
}

let queue: Promise<unknown> = Promise.resolve()

/** 来た順に1つずつ行う。呼んだフックは待たず、失敗しても表示が欠けるだけにする */
function later(work: () => Promise<unknown>): void {
  queue = queue.then(work).catch(() => undefined)
}

function change($: EngineInterface, by: (b: Board, now: number) => Board): void {
  later(async () => {
    const now = await $.clock.now()
    await update($, board, b => by(b, now))
  })
}

/** モデル名とコンテキスト使用率を読み直す。圧縮の直後など、使用率が分からない間は消える */
function measure($: EngineInterface): void {
  later(async () => {
    const model = await $.session.model()
    const { percent } = (await $.session.usage()).context
    await update($, board, b => ({ ...b, model, context: percent }))
  })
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
    measure($)
    return next(e)
  })

  // 設定のフックが拒否した呼び出しは `tool.check` まで来ないので、ここで拒否の行を足す
  on('classic.PreToolUse', async ($, e, next) => {
    const decided = await next(e)
    const id = e.tool_use_id
    if (decided.deny !== undefined && id !== undefined) {
      const seen = classify(e.tool, e as unknown as Record<string, unknown>)
      later(async () => {
        const now = await $.clock.now()
        const label = await masked($, seen.label, e.tool)
        await update($, board, b => finish(start(b, { ...seen, id, label, startedAt: now }), id, 'deny', now))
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
      const now = await $.clock.now()
      const label = await masked($, seen.label, e.tool)
      await update($, board, b => start(b, { ...seen, id, label, startedAt: now, ...(e.agentId === undefined ? {} : { by: e.agentId }) }))
    })
    const verdict = await next(e)
    if (verdict.decision === 'deny') change($, (b, now) => finish(b, id, 'deny', now))
    return verdict
  })

  on('classic.PostToolUse', ($, e, next) => {
    change($, (b, now) => finish(b, e.tool_use_id, 'ok', now))
    return next(e)
  })

  on('classic.PostToolUseFailure', ($, e, next) => {
    change($, (b, now) => finish(b, e.tool_use_id, e.is_interrupt === true ? 'stop' : 'err', now))
    return next(e)
  })

  on('classic.PermissionDenied', ($, e, next) => {
    change($, (b, now) => finish(b, e.tool_use_id, 'deny', now))
    return next(e)
  })

  on('classic.PostToolBatch', ($, e, next) => {
    const ids = new Set(e.tool_calls.map(call => call.tool_use_id))
    change($, (b, now) => batchEnded(b, ids, now))
    if (e.agent_id === undefined) measure($)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const { agentId } = started
    // ワークフローのエージェントと別ペインの teammate は、終わりが届くとは限らないので行にしない
    if (agentId !== undefined && e.workflow === undefined && e.isTeammate !== true) {
      later(async () => {
        const now = await $.clock.now()
        const label = await masked($, e.description, e.subagentType)
        await update($, board, b => spawned(b, agentId, e.tool_use_id, label, now))
      })
    }
    return started
  })

  on('turn.complete', ($, e, next) => {
    const { agentId } = e
    if (agentId !== undefined) {
      change($, (b, now) => agentEnded(b, agentId, e.reason === 'answer' ? 'ok' : e.reason === 'aborted' ? 'stop' : 'err', now))
      return next(e)
    }
    change($, turnEnded)
    later(async () => {
      const asked = await $.clock.now()
      const live = new Set((await $.agent.list()).filter(a => LIVE.has(a.status)).map(a => a.id))
      await update($, board, b => agentsChecked(b, live, asked, asked))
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
    const { Box, Text } = $.ui.resolve(e)
    const running = runningCount(b)
    const state = running > 0 ? `● 実行中 ${running}` : e.props.isWorking ? '◌ 考え中' : '○ 待機中'
    const used = b.context
    const counts = STATIONS.filter(([id]) => b.counts[id]).map(([id, name]) => `${name} ${b.counts[id]}`)

    return (
      <Box flexDirection="column">
        <Text wrap="truncate-end" maxLines={1}>
          <Text color={running > 0 || e.props.isWorking ? 'success' : 'inactive'}>{state}</Text>
          {used === undefined ? '' : '  '}
          {used === undefined ? '' : <Text color={used >= 90 ? 'error' : used >= 70 ? 'warning' : 'suggestion'}>{`${gauge(used)} ${used}%`}</Text>}
          {b.model === undefined ? '' : `  ${shortModel(b.model)}`}
          <Text dimColor>{counts.length === 0 ? '' : `  ${counts.join(' · ')}`}</Text>
          <Text color="error">{b.faults === 0 ? '' : `  ✕ ${b.faults}`}</Text>
        </Text>
        {rowsOf(b, Math.min(ROWS, e.props.maxRows - 1)).map(row => {
          const mark = MARK[row.status]
          const name = STATIONS.find(([id]) => id === row.station)?.[1] ?? ''
          const took = row.endedAt === undefined ? '' : duration(row.endedAt - row.startedAt)
          return (
            <Text wrap="truncate-end" maxLines={1} dimColor={row.status === 'ok' || row.status === 'stop'}>
              {row.by === undefined ? '  ' : '  ↳ '}
              <Text color={mark.color}>{mark.glyph}</Text>
              {` ${name}  ${row.label}${took === '' ? '' : `  ${took}`}`}
            </Text>
          )
        })}
      </Box>
    )
  })
}
