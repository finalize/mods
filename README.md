# mods

Claude Code 用の自作 mod です。

| mod | 内容 |
| --- | --- |
| [activity-band](./activity-band) | 入力欄の真上に、いまの動き、コンテキスト使用率、利用上限の使用率をテキストで出す |

## 使い方

マーケットプレイスには出していません。clone したフォルダを指定して使います。

```
git clone https://github.com/finalize/mods.git
claude --plugin-dir ./mods/activity-band
```

いつも読み込むなら、`~/.claude/settings.json` の `env` に絶対パスを書きます。

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/mods/activity-band" } }
```
