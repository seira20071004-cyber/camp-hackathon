# 連帯責任タイマー

友達と同じグループで集中するための、スマホ向けWebアプリです。みんなで1本の木を育て、だれか1人でも画面を離れたら、全員に警告が出て木が切り倒されます。

公開URL: https://rentai-timer.web.app

技育CAMPハッカソンのチーム作品です（蒼大・内田征良・たいち・はる）。

## 使い方

1. 名前を決めて、右下の＋からグループを作ります。招待キーか招待リンクを友達に送ります。
2. 集中する時間（25分・30分・60分・自由）を選び、参加する人が「今回参加する（準備OK）」を押します。
3. スタートすると3秒のカウントダウンのあと、全員の画面で木が育ち始めます。スタート後は途中から参加できません。
4. だれかがホームボタンや別のアプリで画面を離れると、全員に警告が出て木が切り倒されます。離れた人が戻ると、最初からやり直します。5分たっても戻らなければ募集画面に戻ります。
5. 時間まで全員が画面を見ていれば完走です。グループの「森」に木が1本増え、合計の集中時間が記録されます。

「残り時間を数字で出す」をオフにすると、数字の代わりに「育成中」と出て、木の育ち具合だけで進み具合が分かります。

## しくみ

- 画面はビルドなしのHTML・CSS・JavaScript（ES modules）です。木の絵は画像を使わず、育ち具合からSVGで描いています。
- データはFirebaseに置いています（匿名ログイン、Cloud Firestore、Firebase Hosting）。Cloud Functionsは使わず、無料のSparkプランだけで動きます。
- 残り時間は保存しません。サーバーには開始時刻だけを保存し、各スマホがサーバーとの時計のずれを直してから残り時間を計算します。
- 画面を離れると、その瞬間に「離脱中」を書き込みます。集中中は20秒おきに「見ています」を書き込み、45秒途切れた人も離脱とみなします。
- 離脱や完走の判定は、画面を開いている参加者のスマホが行います。判定はトランザクションの中で最新の記録を読み直してから書き込みます。
- `firestore.rules` で、グループの状態を決まった順番でしか変えられないようにしています。開始時刻はサーバーの時刻だけ、参加者はスタートの瞬間に決まり、合計時間は終了時刻を過ぎてから1セット分だけ増やせます。

## ファイル

| 場所 | 中身 |
| --- | --- |
| `prototype/index.html` | 画面の入れ物 |
| `prototype/app.js` | アプリ本体（画面の流れ、Firestoreとのやりとり、離脱の判定） |
| `prototype/tree.js` | 木と森の絵 |
| `prototype/icons.js` | アイコン |
| `prototype/style.css` | 見た目 |
| `prototype/firebase-config.js` | Firebaseプロジェクトの接続情報 |
| `firestore.rules` | Firestoreのセキュリティルール |
| `firebase.json` | 公開の設定（`prototype/` を公開する） |

`public/`、`server.js`、`test/`、`android/` は、最初に作ったNode.js版とAndroid版（Camp Focus）です。今のアプリでは使っていません。

## 手元で動かす

[Firebase CLI](https://firebase.google.com/docs/cli) を入れて、`firebase login` でプロジェクト `rentai-timer` に入れるアカウントでログインします。

```sh
firebase serve --only hosting --project rentai-timer
```

表示されたアドレス（例: http://localhost:5000）を開きます。データは本物のFirestoreに書き込まれます。

1台のPCで2人分を試すときは、URLに `?u=a`、`?u=b` のように付けて、別々のタブで開きます。それぞれ別のユーザーとして動きます。

## 公開する

```sh
firebase deploy --only hosting --project rentai-timer
```

セキュリティルールを変えたときは `--only hosting,firestore:rules` にします。
