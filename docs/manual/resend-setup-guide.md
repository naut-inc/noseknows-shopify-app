# Resend セットアップガイド (ステータス確認メール送信)

> 作成日: 2026-04-24
> 対象: NOSE KNOWS 運用担当者・クライアント様
> 関連機能: 公開ステータス確認ページ (`/pages/status-check`) からのメール送信

---

## このドキュメントで分かること

このサイトでは、ログインせずに「自分の抽選状態」を確認したいユーザーへ
**メールで確認用リンクを送る** 仕組みを用意しています。
そのメールを実際に送信するために **Resend (リセンド)** というメール送信サービスを使います。

このガイドでは、**Resendのアカウント作成からNOSE KNOWSのドメインで送信できるようになるまで**、
および **Vercel側で必要な設定** を、非エンジニアでも作業できるように順を追って説明します。

---

## 1. Resendとは何か / なぜ必要か

- **Resend** は「Webサービスからメールを送る」ための専門サービスです (SendGrid や Mailgun と同系統)。
- 通常のメールアドレス (例: `info@noseknows.jp`) から直接大量に送ろうとすると、迷惑メール判定されて届かなくなる、送信元のドメインが悪用されるといった問題があります。
- Resend を間に挟むことで、**迷惑メールに入らず、かつ noseknows.jp のメールアドレスから送ったように見える** ようにできます。
- 料金は **毎月3,000通までは無料** (Freeプラン) で、NOSE KNOWS のステータス確認用途なら当面この枠で足ります。

---

## 2. アカウント作成 (Freeプラン)

1. <https://resend.com/signup> にアクセス
2. 「Sign up with Email」または Google アカウントで登録
3. 登録後、管理画面 (<https://resend.com/dashboard>) に入れます
4. プランは **Free** のまま (月3,000通まで無料)

> ポイント: アカウント所有者は可能であれば **クライアント様の共通メール** で作ることをおすすめします
> (退職などで引き継げなくなるのを避けるため)。

---

## 3. ドメイン追加と DNS レコード設定

ステータス確認メールを `status@noseknows.jp` のような noseknows.jp のアドレスで送るため、
**noseknows.jp ドメインを Resend に登録 → DNSレコードを追加** します。

### 3.1 Resend ダッシュボード側

1. ダッシュボード左メニュー **Domains** → **Add Domain**
2. Domain に `noseknows.jp` を入力 → **Add**
3. Resend が 3〜4件の DNSレコード (SPF / DKIM / MX / DMARC) を表示します
4. 画面を閉じずに残しておく (次の手順でコピペするため)

### 3.2 DNS側 (noseknows.jp を管理している DNS プロバイダ)

noseknows.jp の DNS がどこで管理されているかにより管理画面は異なります (ムームードメイン、お名前.com、Cloudflare など)。
**「DNSレコード追加」の画面から以下のようなレコードを追加** してください。
Resendダッシュボードに表示されたレコードを **1件ずつそのままコピーペースト** すればOKです。

例 (Resend側が表示する値とほぼ同じ):

| タイプ | ホスト名 (Name) | 値 (Value) | 備考 |
|--------|-----------------|-----------|------|
| TXT | `send.noseknows.jp` | `v=spf1 include:amazonses.com ~all` | SPF |
| TXT | `resend._domainkey.noseknows.jp` | `p=MIGfMA0G...` (長い文字列) | DKIM |
| MX | `send.noseknows.jp` | `feedback-smtp.eu-west-1.amazonses.com` (優先度 10) | Return-Path |
| TXT | `_dmarc.noseknows.jp` | `v=DMARC1; p=none;` | DMARC (推奨) |

> **反映には最大 48時間** かかります (多くの場合は数分〜数時間)。

### 3.3 Verified 状態の確認

1. DNSレコードを追加したら、Resend ダッシュボードの Domains 画面で **Verify DNS Records** ボタンを押す
2. 全レコードが緑のチェックマーク (`Verified`) になれば成功
3. もし赤い ✗ のままなら、数分〜1時間ほど待って再度 Verify を押してみてください

---

## 4. API Key の発行

メール送信に使う API キーを発行します。

1. Resend ダッシュボード左メニュー **API Keys** → **Create API Key**
2. 名前: `NOSE KNOWS production` など (後から識別できる名前)
3. Permission: **Full Access** (または `Sending access`)
4. **Domain: `noseknows.jp`** (verifyしたドメインに限定するのが推奨)
5. 作成されたキー (`re_xxxxxxxxxxxx`) を **必ずこの画面でコピー** (あとから再表示できません)

---

## 5. Vercel 環境変数の設定

NOSE KNOWS のアプリ (noseknows-app) は Vercel 上で動いています。
Resend の API キーや署名鍵を Vercel の **環境変数** に登録します。

### 5.1 登録する変数一覧

| 変数名 | 値の例 | 必須 | 用途 |
|--------|--------|------|------|
| `RESEND_API_KEY` | `re_xxxxxxxxxxxx` | 必須 | Resend API キー (手順4で取得) |
| `STATUS_LINK_SIGNING_SECRET` | ランダム32byte文字列 | 必須 | 署名URLの秘密鍵 |
| `STATUS_LINK_FROM_EMAIL` | `status@noseknows.jp` | 任意 | 送信元 (未設定時はこれがデフォルト) |
| `STATUS_LINK_TTL_MINUTES` | `15` | 任意 | リンク有効期限 (未設定時は15分) |

### 5.2 署名鍵 (`STATUS_LINK_SIGNING_SECRET`) の生成

ターミナル (Mac の「ターミナル」アプリ) で以下のコマンドを実行すると、
安全なランダム値が1行出力されます。

```bash
openssl rand -base64 32
```

出力例:
```
Kx4pTfjR9vL8s2aZBqN6uY+e0wGdH3mJ7cFoV1lEsAo=
```

この文字列をそのまま `STATUS_LINK_SIGNING_SECRET` の値にします。
**一度設定したら途中で変更しない** でください (変更すると発行済みリンクが全て無効になります)。

### 5.3 Vercel ダッシュボードでの登録手順

1. <https://vercel.com/> にログイン
2. プロジェクト **noseknows-shopify-app** を開く
3. 上部メニュー **Settings** → 左メニュー **Environment Variables**
4. 各変数について:
   - Key: 上記の変数名を入力
   - Value: 値を貼り付け
   - Environment: **Production** と **Preview** の両方にチェック
   - **Save** ボタン

> ポイント: 改行 (`\n`) が混入しないよう、**コピーペーストの際に末尾の改行が入らないか** を確認してください。
> 過去、LINE の設定で `echo` の改行混入により aud 検証が失敗した事例があります。

### 5.4 CLI で設定する場合 (上級者向け)

```bash
# プロジェクトディレクトリで
printf "re_xxxxxxxxxxxx" | vercel env add RESEND_API_KEY production
printf "Kx4pTfjR9vL8s2aZBqN6uY+e0wGdH3mJ7cFoV1lEsAo=" | vercel env add STATUS_LINK_SIGNING_SECRET production
printf "status@noseknows.jp" | vercel env add STATUS_LINK_FROM_EMAIL production
```

必ず `printf` を使ってください (`echo` だと末尾に改行が入ります)。

### 5.5 設定後は再デプロイが必要

環境変数は **追加しただけでは反映されません**。
Vercel ダッシュボードの **Deployments** から最新 Production デプロイを開き、
右上の `Redeploy` を押すか、ローカルから `vercel --prod` を実行して下さい。

---

## 6. 送信テスト

### 6.1 Resend ダッシュボードからテスト

1. Resend ダッシュボード **Emails** → **Send Test Email**
2. From: `NOSE KNOWS <status@noseknows.jp>`
3. To: 自分が受信できるメール
4. Subject と Body は適当でOK
5. 送信 → 自分のメールボックスに届けば Resend ドメイン認証は成功

### 6.2 実エンドポイントでテスト (`/apps/nk/status-link/request`)

Shopifyストアでステータス確認フォームを使うのが本番同等の確認ですが、
CLI からも `curl` で叩けます。

```bash
curl -X POST "https://noseknows.jp/apps/nk/status-link/request" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "自分の登録済みメール@example.com",
    "hp_field": "",
    "_t": '"$(($(date +%s) - 10))"'
  }'
```

- **成功時のレスポンス**: `{"ok":true,"status":"sent"}`
- **存在しないメールを入れても同じレスポンスが返る** のが正しい挙動 (エンメレーション防止)
- 登録済みメールに実際にメールが届けば OK

届いたメール内のリンクをクリック → `/pages/status?t=...` に遷移 → 状態が表示されれば全通し成功。

---

## 7. よくあるつまづき

### 7.1 Resend で Verified にならない

- **DNSの反映待ち**: 最大48時間かかることがあります。数時間待ってから再度 Verify してください。
- **TTL の設定**: DNSプロバイダによっては TTL を 1時間程度に短くしておくと反映が早くなります。
- **レコードの末尾の空白**: コピペで末尾にスペースが混入していないか確認してください。

### 7.2 既存の SPF レコードと競合する

- 既に noseknows.jp に別のメール送信サービス用 SPF (`v=spf1 ...`) がある場合、**1ドメインに複数のSPF TXTレコードを置けません**。
- その場合は、既存レコードに `include:amazonses.com` を追加して1行にまとめます:
  ```
  v=spf1 include:_spf.google.com include:amazonses.com ~all
  ```

### 7.3 迷惑メール扱いされる

- **DKIM が Verified になっていない** 場合、受信側で迷惑メール判定されやすくなります → DNS再確認
- `STATUS_LINK_FROM_EMAIL` は **Resend で Verified されたドメイン** のものを使ってください。
  例えば `status@example.com` のように別ドメインを使うと送信できません。
- DMARC (`_dmarc.noseknows.jp`) を `v=DMARC1; p=none;` で設定しておくと受信側の扱いが良くなります。

### 7.4 送信しても「送信しました」と出るのにメールが届かない

エンメレーション防止のため、API は **存在しないメール** にも `{ok:true, status:"sent"}` を返します。
- **顧客が本当に Shopify に登録済みか** を Shopify Admin で確認してください (検索 → 該当メールで顧客ヒットするか)
- Resend の **Logs** 画面で送信履歴を確認 (送信がそもそも試行されていなければ、顧客未登録です)
- Vercel の **Logs** 画面で `status-link: email send failed:` というエラーログが出ていないか確認

### 7.5 リンクを踏んだら「リンクの有効期限が切れています」と出る

- リンクは発行から **15分** で失効します。再度フォームから送信し直してください。
- `STATUS_LINK_SIGNING_SECRET` を **誤って変更した** 場合、過去に発行されたリンクはすべて失効します。

---

## 8. コスト

| プラン | 月間送信数 | 料金 |
|--------|-----------|------|
| **Free** | 3,000通/月 | **$0 (無料)** |
| Pro | 50,000通/月〜 | $20/月〜 |

NOSE KNOWS のステータス確認は **本人が自分で送信する** 用途のみ (同一ユーザー3時間3回レート制限あり)。
月間リクエスト数は Drop 運営規模なら **数百〜千通程度** に収まる想定で、当面 Free プランで十分です。

超過しそうになったら Resend から通知が来るので、その時点で Pro に切り替えれば OK です。

---

## 9. トラブル時の連絡先

- Resend 公式ドキュメント: <https://resend.com/docs>
- Resend サポート: support@resend.com
- NOSE KNOWS 側の設定・コード: 開発担当 (キドユウタ) にご連絡ください

---

## 付録: DNS プロバイダ別のレコード追加手順リンク

| プロバイダ | URL |
|------------|-----|
| お名前.com | <https://help.onamae.com/answer/7883> |
| ムームードメイン | <https://support.muumuu-domain.com/hc/ja/articles/360000348743> |
| Cloudflare | <https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/> |
| Route 53 (AWS) | <https://docs.aws.amazon.com/ja_jp/Route53/latest/DeveloperGuide/resource-record-sets-creating.html> |

noseknows.jp の DNS がどこで管理されているかは、クライアント様と事前にご確認ください。
