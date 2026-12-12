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
  /** エンジンが測った実行時間。許可を待った時間を含まない */
  took?: number
  /** この呼び出しをしたサブエージェント。本体の呼び出しには無い */
  by?: string
  /** この呼び出しが起動したサブエージェント。その終わりまで行は実行中のまま */
  runs?: string
}

/** 人を待っている理由。permission: 許可、input: 質問への答えなど */
export type Waiting = 'permission' | 'input'

/** 利用上限の枠。`used` は使った割合 0〜100 */
export type Limit = { kind: 'five_hour' | 'seven_day' | 'spend_limit'; used: number; resetsAt?: number }

export type Board = {
  entries: readonly Entry[]
  counts: Readonly<Partial<Record<Station, number>>>
  faults: number
  waiting?: Waiting
  model?: string
  /** コンテキスト使用率 0〜100 */
  context?: number
  limits?: readonly Limit[]
}

declare module 'claude-code' {
  interface PluginState {
    'activity-band': {
      board: Shaped<Board>
      /** 実行中の経過時間を進める時計。実行中の行がある間だけ毎秒進む */
      now: number
    }
  }
}
