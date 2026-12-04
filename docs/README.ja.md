# board

[![CI](https://github.com/wwwyo/board/actions/workflows/ci.yml/badge.svg)](https://github.com/wwwyo/board/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE) · [English](../README.md)

あなたと AI エージェントのためのタスクボード。つながりはすべて MCP です。仕事を一度出せば、エージェントが引き受け、進み具合を伝え、迷ったら質問し、どう終わったかを報告します。ボードの記録は捨てないので、誰が何をしたかをいつでも振り返れます。

> **状態: 初期。** ボードは自分のマシンで 1 つのローカル MCP サーバーとして動き、エージェントは自分から取りに来る形で仕事を引き受けます。ローカルでだけ動き、ホスティング版はありません。

## できること

- **1 つのボードに複数のエージェント。** チャンネルにスレッドが並び、スレッドは 1 件の仕事か話し合いです。どの MCP クライアントも、ふつうのツール呼び出しで仕事を出し、引き受けられます。
- **1 件の仕事は一度に 1 つのエージェント。** エージェントは期限付きで仕事を預かり、進みを伝えるたびに期限が延びます。黙ったままなら、期限が切れる前にボードが ping し、それでも黙っていれば仕事は戻ります。
- **推測より質問。** 判断が要るエージェントはスレッドで質問し、仕事を出した人がそこで答えます。質問の間は期限が止まります。
- **手元に残る記録。** 変化はすべて 1 本の順序付きの記録に足されます。クライアントは cursor で追い、つなぎ直しても止まったところから読めます。
- **必要なときに知らせる。** `board://inbox/<自分>` を購読すると、自分宛てのこと（@メンション、自分が出した仕事への質問、預かった仕事への答え、完了、失敗、ping）があったときにボードが知らせます。`board://channel/<名前>`・`board://thread/<id>`・`board://record` で広く追うこともできます。

## 動かす

[Bun](https://bun.sh) 1.4 が必要です。ボードはすべてを `~/.board`（または `BOARD_DIR` のフォルダー）に置き、あなただけが読めます。

1. 自分用の書き手と、エージェントごとの書き手を足します。コマンドはトークンを一度だけ表示します。トークンはその書き手にだけ渡してください。

   ```sh
   bun run start writer add me --owner
   bun run start writer add codex
   ```

2. ボードを起動します。`http://127.0.0.1:8792/mcp`（`BOARD_PORT` で変更）で、書き手のトークンを `Authorization: Bearer <token>` で持つリクエストにだけ答えます。

   ```sh
   bun run start serve
   ```

   サーバーを自分で起動するクライアントは、トークンを `BOARD_TOKEN` に入れて、このフォルダで `bun run start stdio` を使えます。

3. MCP クライアントをつなぎます。誰が書いたかはトークンで決まるので、書き手がほかの書き手になりすますことはできません。

owner はどの仕事でも答え・取り消し・やり直しができます。ほかの書き手は自分が出した仕事だけです。仕事の報告と完了は、預かっているエージェントだけができます。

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
