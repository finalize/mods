// 表示する中身の組み立て。エンジンには触れない純粋な関数だけを置く。
//
// 決めごと
// - ラベルに入力の中身（コマンド全文、検索語、URL のパス）は出さない。認証情報が混ざり得るため、
//   説明文・コマンド名・パスの末尾2つ・ホスト名だけを使う（説明文の伏せ字は register が掛ける）
// - 実行中の行は、後から何件来ても完了した行より先に出す
// - サブエージェントを起動した行は、ツールが返っても、そのエージェントが終わるまで実行中のまま
// - 許可されなかった呼び出しには成功も失敗も届かない。同じ組の結果がそろった時点で「拒否」として閉じる
// - 中断された呼び出しは、ターンの終わりに「中断」として閉じる。失敗には数えない
import type { Board, Entry, Station, Status } from '../types'

type Closed = Exclude<Status, 'run'>

/** 覚えておく完了済みの行数 */
export const KEEP = 30

export const EMPTY: Board = { entries: [], counts: {}, faults: 0 }

export const STATIONS: readonly (readonly [Station, string])[] = [
  ['shell', 'シェル'],
  ['files', 'ファイル'],
  ['web', 'Web'],
  ['mcp', 'MCP'],
  ['agent', 'エージェント'],
  ['skill', 'スキル'],
  ['other', 'その他'],
]

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob'])

/** 制御文字と改行を落として1行にする。長さはそのまま */
const oneLine = (value: unknown): string => (typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : '')

/** 画面に出す長さに収めた1行。伏せ字の後に使う。先に切ると、途中で切れた認証情報が伏せ字をすり抜ける */
export function clean(value: unknown, max = 100): string {
  const line = oneLine(value)
  const chars = [...line]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line
}

const lastTwo = (path: unknown): string =>
  typeof path === 'string' ? path.split(/[/\\]/).filter(Boolean).slice(-2).join('/') : ''

function hostOf(url: unknown): string {
  try {
    return new URL(String(url)).hostname
  } catch {
    return ''
  }
}

const firstWord = (value: unknown): string => (typeof value === 'string' ? (value.trim().split(/\s/)[0] ?? '') : '')

/** コマンドの名前だけ。`TOKEN=… cmd` のような形は、値を出さないよう名前も取らない */
function commandName(command: unknown): string {
  const first = firstWord(command)
  return /^[\w./~-]+$/.test(first) ? (first.split('/').pop() ?? '') : ''
}

function sorted(tool: string, input: Readonly<Record<string, unknown>>): { station: Station; label: string } {
  if (tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor') {
    return { station: 'shell', label: oneLine(input.description) || commandName(input.command) || 'コマンド' }
  }
  if (FILE_TOOLS.has(tool)) {
    return { station: 'files', label: `${tool} ${lastTwo(input.file_path ?? input.notebook_path ?? input.path)}` }
  }
  if (tool === 'WebFetch') return { station: 'web', label: hostOf(input.url) }
  if (tool === 'WebSearch') return { station: 'web', label: tool }
  if (tool === 'Agent' || tool === 'Task') return { station: 'agent', label: oneLine(input.description) || oneLine(input.subagent_type) }
  if (tool === 'Skill') return { station: 'skill', label: firstWord(input.skill) }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (mcp) return { station: 'mcp', label: `${mcp[1]?.replace(/^(?:claude_ai|plugin)_/, '')}: ${mcp[2]}` }
  return { station: 'other', label: tool }
}

/** ラベルは長さを切らずに返す。伏せ字を掛けてから `clean` で切る */
export function classify(tool: string, input: Readonly<Record<string, unknown>>): { station: Station; label: string } {
  const { station, label } = sorted(tool, input)
  return { station, label: oneLine(label) || oneLine(tool) }
}

/** `claude-opus-5-5` を `Opus 5.5` に。日付の付いた形からは日付を落とす */
export function shortModel(id: string): string {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id)
  if (!m?.[1]) return clean(id, 30)
  return `${m[1][0]?.toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
}

const isRunning = (e: Entry): boolean => e.status === 'run'

/** 完了した行を新しいほうから KEEP 件だけ残す。実行中の行は落とさない */
function trimmed(b: Board): Board {
  let room = KEEP
  const entries = b.entries
    .toReversed()
    .filter(e => isRunning(e) || room-- > 0)
    .toReversed()
  return { ...b, entries }
}

export function start(b: Board, entry: Omit<Entry, 'status'>): Board {
  return {
    ...b,
    entries: [...b.entries, { ...entry, status: 'run' }],
    counts: { ...b.counts, [entry.station]: (b.counts[entry.station] ?? 0) + 1 },
  }
}

function close(b: Board, which: (e: Entry) => boolean, status: Closed, at: number): Board {
  let closed = 0
  const entries = b.entries.map(e => {
    if (!isRunning(e) || !which(e)) return e
    closed++
    return { ...e, status, endedAt: at }
  })
  if (closed === 0) return b
  return trimmed({ ...b, entries, faults: b.faults + (status === 'err' || status === 'deny' ? closed : 0) })
}

/** ツールが返った。起動したエージェントがまだ動いている行は、そのエージェントの終わりに任せる */
export const finish = (b: Board, id: string, status: Closed, at: number): Board =>
  close(b, e => e.id === id && e.runs === undefined, status, at)

/** 同じ組の呼び出しの結果がそろった。まだ開いている行は、許可されず実行されなかったもの */
export const batchEnded = (b: Board, ids: ReadonlySet<string>, at: number): Board =>
  close(b, e => ids.has(e.id) && e.runs === undefined, 'deny', at)

/**
 * サブエージェントが起動した。Agent ツールの行があればそれに結び、無ければ（/subtask など）行を足す。
 * バックグラウンドの起動では、ツールの完了が先に届いて行が閉じていることがある。そのときは実行中に戻す
 */
export function spawned(b: Board, agentId: string, toolUseId: string, label: string, at: number): Board {
  const own = b.entries.find(e => e.id === toolUseId && e.station === 'agent' && e.runs === undefined)
  if (own) {
    const { endedAt: _, ...rest } = own
    return { ...b, entries: b.entries.map(e => (e === own ? { ...rest, status: 'run', runs: agentId } : e)) }
  }
  return start(b, { id: `agent:${agentId}`, station: 'agent', label: clean(label) || 'サブエージェント', startedAt: at, runs: agentId })
}

/** サブエージェントが終わった。その行と、返らなかった呼び出しを閉じる。それが起動した別のエージェントは残す */
export function agentEnded(b: Board, agentId: string, status: Closed, at: number): Board {
  const own = close(b, e => e.runs === agentId, status, at)
  return close(own, e => e.by === agentId && e.runs === undefined, 'stop', at)
}

/** 本体のターンが終わった。返らなかった呼び出しを閉じる。動き続けるエージェントは残す */
export const turnEnded = (b: Board, at: number): Board => close(b, e => e.by === undefined && e.runs === undefined, 'stop', at)

/** 終わりの知らせを取りこぼしたエージェントの行を閉じる。`asked` より後に始まった行は、一覧に間に合っていないだけかもしれない */
export const agentsChecked = (b: Board, live: ReadonlySet<string>, asked: number, at: number): Board =>
  close(b, e => e.runs !== undefined && !live.has(e.runs) && e.startedAt < asked, 'stop', at)

/** 出す行。実行中が先、それぞれ新しい順 */
export function rowsOf(b: Board, max: number): readonly Entry[] {
  const newest = b.entries.toReversed()
  return [...newest.filter(isRunning), ...newest.filter(e => !isRunning(e))].slice(0, Math.max(0, max))
}

export const runningCount = (b: Board): number => b.entries.filter(isRunning).length

/** 使用率の棒。0 でなければ最低1目盛り、100 でなければ満杯にしない */
export function gauge(percent: number, cells = 10): string {
  const raw = Math.round((percent / 100) * cells)
  const full = percent <= 0 ? 0 : percent >= 100 ? cells : Math.min(cells - 1, Math.max(1, raw))
  return '▰'.repeat(full) + '▱'.repeat(cells - full)
}

/** 1秒未満は空。`3s`、`2m05s`、`1h02m` */
export function duration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 1) return ''
  if (s < 60) return `${s}s`
  const two = (n: number): string => String(n).padStart(2, '0')
  if (s < 3600) return `${Math.floor(s / 60)}m${two(s % 60)}s`
  return `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}m`
}
