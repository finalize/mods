// 表示する中身の組み立て。エンジンには触れない純粋な関数だけを置く。
//
// 決めごと
// - ラベルに入力の中身（コマンド全文、検索語、URL のパス）は出さない。認証情報が混ざり得るため、
//   説明文・コマンド名・パスの末尾2つ・ホスト名だけを使う（説明文の伏せ字は register が掛ける）
// - 実行中の行、終わった行の順に出す。サブエージェントの作業は、起動した行のすぐ下に入れる
// - 許可待ちは1行目だけに出す。どの呼び出しが待っているかは知らされないので、行には印を付けない
// - サブエージェントを起動した行は、ツールが返っても、そのエージェントが終わるまで実行中のまま
// - 許可されなかった呼び出しには成功も失敗も届かない。同じ組の結果がそろった時点で「拒否」として閉じる
// - 待機中は1行に畳む。終わった行も、返らなかった呼び出しも、ターンの終わりに片付ける
import type { Board, Entry, Limit, Station, Status, Waiting } from '../types'

type Closed = Exclude<Status, 'run'>

/** 覚えておく完了済みの行数 */
export const KEEP = 30

/** 実行中の行が使える行数と、終わった行を足してよい行数 */
export const MOST = 5
const USUAL = 3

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

function close(b: Board, which: (e: Entry) => boolean, status: Closed, at: number, took?: number): Board {
  let closed = 0
  const entries = b.entries.map(e => {
    if (!isRunning(e) || !which(e)) return e
    closed++
    return { ...e, status, endedAt: at, ...(took === undefined ? {} : { took }) }
  })
  if (closed === 0) return b
  return trimmed({ ...b, entries, faults: b.faults + (status === 'err' || status === 'deny' ? closed : 0) })
}

/** ツールが返った。起動したエージェントがまだ動いている行は、そのエージェントの終わりに任せる */
export const finish = (b: Board, id: string, status: Closed, at: number, took?: number): Board =>
  close(b, e => e.id === id && e.runs === undefined, status, at, took)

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
    const { endedAt: _, took: __, ...rest } = own
    return { ...b, entries: b.entries.map(e => (e === own ? { ...rest, status: 'run', runs: agentId } : e)) }
  }
  return start(b, { id: `agent:${agentId}`, station: 'agent', label: clean(label) || 'サブエージェント', startedAt: at, runs: agentId })
}

/** 止まっていたサブエージェントが再開した。行が残っていれば実行中に戻し、無ければ足す。新しい起動ではないので数えない */
export function resumed(b: Board, agentId: string, label: string, at: number): Board {
  if (b.entries.some(e => e.runs === agentId && isRunning(e))) return b
  const { entries } = spawned({ ...b, entries: b.entries.filter(e => e.runs !== agentId) }, agentId, '', label, at)
  return { ...b, entries }
}

/** サブエージェントが終わった。その行と、返らなかった呼び出しを閉じる。それが起動した別のエージェントは残す */
export function agentEnded(b: Board, agentId: string, status: Closed, at: number): Board {
  const own = close(b, e => e.runs === agentId, status, at)
  return close(own, e => e.by === agentId && e.runs === undefined, 'stop', at)
}

/** 本体のターンが終わった。動き続けるエージェントとその作業だけを残す */
export const turnEnded = (b: Board): Board => ({
  ...b,
  entries: b.entries.filter(e => isRunning(e) && (e.by !== undefined || e.runs !== undefined)),
})

/** 終わりの知らせを取りこぼしたエージェントの行を、中の作業ごと閉じる。`asked` より後に始まった行は、一覧に間に合っていないだけかもしれない */
export const agentsChecked = (b: Board, live: ReadonlySet<string>, asked: number, at: number): Board =>
  close(b, e => [e.runs, e.by].some(id => id !== undefined && !live.has(id)) && e.startedAt < asked, 'stop', at)

export type Row = { entry: Entry; depth: number }

/**
 * 出す行を上から。実行中、終わったものの順で、それぞれ新しい順。子は、動いている親のすぐ下に入る。
 * 動いているエージェントの下には、実行中の作業だけを出す。無ければ最後の作業を1つ。終わったエージェントの下には出さない
 */
export function rowsOf(b: Board, max = MOST): readonly Row[] {
  const childrenOf = (e: Entry): readonly Entry[] => {
    if (e.runs === undefined || !isRunning(e)) return []
    const all = b.entries.filter(c => c.by === e.runs)
    const live = all.filter(isRunning)
    return live.length > 0 ? live.toReversed() : all.slice(-1)
  }
  const tree = (e: Entry, depth: number): Row[] => [{ entry: e, depth }, ...childrenOf(e).flatMap(c => tree(c, depth + 1))]

  // 親が動いていればその下に出る。親が終わっていれば、動いている子だけを自分の行として出す
  const isRoot = (e: Entry): boolean => {
    const parent = e.by === undefined ? undefined : b.entries.find(p => p.runs === e.by)
    return parent === undefined || (isRunning(e) && !isRunning(parent))
  }
  const roots = b.entries.filter(isRoot).toReversed()
  const all = roots.filter(isRunning).flatMap(e => tree(e, 0))
  // 入りきらないときは、終わった作業より実行中の行を残す
  const live = all.length > max ? all.filter(r => isRunning(r.entry)) : all
  const rest = roots.filter(e => !isRunning(e)).map(e => ({ entry: e, depth: 0 }))
  return [...live, ...rest].slice(0, Math.max(0, Math.min(max, Math.max(USUAL, live.length))))
}

export const runningCount = (b: Board): number => b.entries.filter(isRunning).length

/** 使用率の棒。0 でなければ最低1目盛り、100 でなければ満杯にしない */
export function gauge(percent: number, cells = 10): string {
  const raw = Math.round((percent / 100) * cells)
  const full = percent <= 0 ? 0 : percent >= 100 ? cells : Math.min(cells - 1, Math.max(1, raw))
  return '▰'.repeat(full) + '▱'.repeat(cells - full)
}

/** 使った割合が多いときの注意の色。テーマの色なので、明るい画面でも暗い画面でも読める */
export const warnOf = (used: number): 'error' | 'warning' | undefined => (used >= 90 ? 'error' : used >= 70 ? 'warning' : undefined)

const LIMITS: readonly Limit['kind'][] = ['five_hour', 'seven_day', 'spend_limit']

/** エンジンが答えた利用上限から、知っている枠だけを決まった順で取る */
export function limitsFrom(raw: readonly { kind: string; percentUsed: number; resetsAt?: string }[]): readonly Limit[] {
  return LIMITS.flatMap(kind => {
    const found = raw.find(l => l.kind === kind)
    if (found === undefined) return []
    const resetsAt = Date.parse(found.resetsAt ?? '')
    return [{ kind, used: found.percentUsed, ...(Number.isNaN(resetsAt) ? {} : { resetsAt }) }]
  })
}

/** 1秒未満は空。`3s`、`2m05s`、`1h02m`、`2d03h` */
export function duration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 1) return ''
  if (s < 60) return `${s}s`
  const two = (n: number): string => String(n).padStart(2, '0')
  if (s < 3600) return `${Math.floor(s / 60)}m${two(s % 60)}s`
  if (s < 86_400) return `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}m`
  return `${Math.floor(s / 86_400)}d${two(Math.floor((s % 86_400) / 3600))}h`
}
