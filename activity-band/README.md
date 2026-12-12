# activity-band

Claude Code の入力欄の真上に、いま何が動いているかをテキストで出す mod です。

```
● 実行中 1  ▰▰▰▱▱▱▱▱▱▱ 32%  Opus 5.5  シェル 12 · ファイル 34 · MCP 3  ✕ 2
  ● シェル  テストを実行中
  · ファイル  Edit hooks/board.ts
  ⊘ シェル  一覧を取得
```

- 1行目: いまの状態、コンテキスト使用率（70% で黄、90% で赤）、モデル、種類ごとの回数、失敗と拒否の数
- 2〜4行目: 直近の動きを3件まで。実行中のものを先に出す
- 印: `●` 実行中、`·` 完了、`✕` 失敗、`⊘` 許可されず実行されなかった、`–` 中断、`↳` サブエージェントの呼び出し

## 使い方

```
git clone https://github.com/finalize/mods.git
claude --plugin-dir ./mods/activity-band
```

いつも読み込むなら、`~/.claude/settings.json` の `env` に `CLAUDE_CODE_PLUGIN_DIRS` として、このフォルダの絶対パスを書きます。
Claude Code 2.1.346 で作り、確かめています。

## 隠す・消す

- 一時的に隠す: `ctrl+x ctrl+a`、または帯の右端の `[-]`
- やめる: `--plugin-dir` を付けずに起動する。`CLAUDE_CODE_PLUGIN_DIRS` に書いたなら、その行を消す

## 扱う情報

ツール呼び出しの入力を受け取りますが、画面に出すのは次のものだけです。コマンドの引数、検索語、URL のパスは出しません。

- シェル: Claude が付けた説明文。無ければコマンド名
- ファイル: ツール名とパスの末尾2つ
- Web: ホスト名
- MCP: サーバー名とツール名
- エージェント: 起動時の短い説明文
- スキル: スキル名

説明文は Claude が書いたものです。認証情報らしい部分は Claude Code の `$.session.redact` で伏せてから出しますが、完全ではありません。
通信、ファイルの読み書き、プロセスの起動はしません。表示する内容は、そのセッションの間だけ Claude Code が持ちます。

ツールの実行、結果、許可の判断は変えません。`tool.call` に登録すると、通すだけでも WebFetch と WebSearch のバックグラウンド移行などが止まるため、観測用のイベント（`tool.check` と classic のフック）だけを使っています。

## 開発

```
claude plugin validate activity-band
claude plugin test activity-band
claude --plugin-dir activity-band
```
