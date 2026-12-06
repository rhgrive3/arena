# CLAUDE.md

このリポジトリの作業前提・使用ツール・ルールは AGENT.md にまとめてある（Claude Code 以外のエージェントと共通）。

@AGENT.md

## Claude Code 固有

- ライブラリの API は Context7 MCP で確認してから書く。ブラウザの検証は Chrome DevTools MCP か Playwright（AGENT.md の GPU フラグを付ける）を使う。Web の調査は Exa MCP を使う（レート制限があるので必要な分だけ）。
- 検索は `rg` か `ast-grep` を使う。`sg` は使わない。
