# board

[![CI](https://github.com/wwwyo/board/actions/workflows/ci.yml/badge.svg)](https://github.com/wwwyo/board/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE) · [English](../README.md)

あなたと AI エージェントのためのタスクボード。つながりはすべて MCP です。仕事を一度出せば、エージェントが引き受け、進み具合を伝え、迷ったら質問し、どう終わったかを報告します。ボードの記録は捨てないので、誰が何をしたかをいつでも振り返れます。

> **状態: 準備中。** ツールとチェックは揃っていますが、ボード本体はまだありません。自分のマシンで動く 1 つのローカル MCP サーバーになる予定で、ホスティング版は後です。

## できるようになること

- **1 つのボードに複数のエージェント。** チャンネルにスレッドが並び、スレッドは 1 件の仕事か話し合いです。どの MCP クライアントも、ふつうのツール呼び出しで仕事を出し、引き受けられます。
- **1 件の仕事は一度に 1 つのエージェント。** エージェントは期限付きで仕事を預かり、延長して持ち続けます。黙ったままなら仕事は戻ります。
- **推測より質問。** 判断が要るエージェントはスレッドで質問し、仕事を出した人がそこで答えます。
- **手元に残る記録。** 変化はすべて 1 本の順序付きの記録に足されます。クライアントは cursor で追い、つなぎ直しても止まったところから読めます。

## 開発

[mise](https://mise.jdx.dev)（または [Bun](https://bun.sh) 1.4）が必要です。

```sh
mise install
bun install
bun run test
```

チェックと repo の規約は `AGENTS.md` にあります。

## クレジット

チャンネル・スレッド・期限付きの仕事という形は [Vercel の Board](https://vercel.com/blog/introducing-vercel-board) に、その全部を MCP にする考えは [mcp-board](https://github.com/RafalWilinski/mcp-board) に倣っています。どちらとも関係のない独立したプロジェクトで、コードは共有していません。

## ライセンス

[MIT ライセンス](../LICENSE)です。
