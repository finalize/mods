export type Station = 'shell' | 'files' | 'web' | 'mcp' | 'agent' | 'skill' | 'other'

/** run: 実行中、ok: 完了、err: 失敗、deny: 許可されず実行されなかった、stop: 結果が届かないまま終わった（中断など） */
export type Status = 'run' | 'ok' | 'err' | 'deny' | 'stop'

export type Entry = {
  id: string
  station: Station
  label: string
  status: Status
  startedAt: number
  endedAt?: number
  /** この呼び出しをしたサブエージェント。本体の呼び出しには無い */
  by?: string
  /** この呼び出しが起動したサブエージェント。その終わりまで行は実行中のまま */
  runs?: string
}

export type Board = {
  entries: readonly Entry[]
  counts: Readonly<Partial<Record<Station, number>>>
  faults: number
  model?: string
  /** コンテキスト使用率 0〜100 */
  context?: number
}

declare module 'claude-code' {
  interface PluginState {
    'activity-band': { board: Shaped<Board> }
  }
}
