# NOSE KNOWS 包括的運用マニュアル

クライアント（ブランドオーナー）と開発者の両方が参照できる、全機能・全設定・全操作を網羅したマニュアルです。

**最終更新:** 2026-03-26

---

## 目次

- [Part 1: システム概要](#part-1-システム概要)
- [Part 2: 顧客フロー（エンドユーザー視点）](#part-2-顧客フローエンドユーザー視点)
- [Part 3: 管理者操作（Shopify Admin GUI）](#part-3-管理者操作shopify-admin-gui)
- [Part 4: LINE連携設定](#part-4-line連携設定)
- [Part 5: Weight Scoring（抽選重み付け）](#part-5-weight-scoring抽選重み付け)
- [Part 6: Fragment（所有権証明）](#part-6-fragment所有権証明)
- [Part 7: デプロイ・環境設定](#part-7-デプロイ環境設定)
- [Part 8: トラブルシューティング](#part-8-トラブルシューティング)
- [Part 9: APIリファレンス](#part-9-apiリファレンス)

---

## Part 1: システム概要

### プロジェクト概要

NOSE KNOWSは「説明できないのに欲しくなる」をコンセプトとした招待制フレグランスブランドです。商品は抽選（Drop）方式で販売されます。一般的なECとは異なり、以下の特徴を持ちます。

- **応募フォーム:** メールアドレスのみで応募できます。アカウント登録不要です。
- **抽選制:** 応募者の中から重み付き抽選で当選者を選びます。
- **24時間購入期限:** 当選後、24時間以内に購入しなければなりません。
- **ペナルティ:** 期限内に購入しなかった場合、次回の抽選から1年間除外されます。
- **Fragment（所有権証明）:** 購入確定後にHMAC生成の固有コードが発行されます。

#### Drop販売の流れ（全体）

```
1. Drop告知（SNS・メール）
2. 応募受付（商品ページ APPLY フォームにメールアドレスを入力）
3. 抽選実行（管理者が curlコマンドでトリガー）
4. 当選通知（LINE優先、Emailフォールバック）
5. 24時間以内に購入（カート→チェックアウト）
6. 購入確定→Fragment発行・NK_EARLYタグ付与
7. 期限切れ者→ペナルティ付与→繰り上げ当選処理
```

---

### アーキテクチャ図

```
[顧客ブラウザ]
    │
    ├── テーマ (Liquid)
    │       ↓ Shopify OS 2.0
    │   [Shopify ストア]
    │   nose-knows.myshopify.com / noseknows.jp
    │       │
    │       ├── App Proxy (/apps/nk/*)
    │       │       ↓
    │       │   [Vercel Functions]
    │       │   noseknows-shopify-app.vercel.app
    │       │       │
    │       │       ├── POST /apps/nk/apply      ← 抽選応募
    │       │       ├── GET  /apps/nk/status     ← ステータス確認
    │       │       ├── POST /apps/nk/liff-verify← LINE認証
    │       │       ├── POST /api/cron/draw      ← 抽選実行（CRON）
    │       │       ├── POST /api/cron/reconcile ← ペナルティ・繰り上げ（CRON）
    │       │       └── POST /webhooks/orders.paid ← 購入記録
    │       │
    │       ├── Shopify Functions
    │       │   extensions/cart-checkout-validation/
    │       │   （カート・チェックアウト時の購入権検証）
    │       │
    │       └── Shopify Flow
    │           （当選タグ付与トリガーでメール送信など）
    │
    ├── [Neon PostgreSQL]
    │   （LotteryApply, LotteryDraw, PurchaseRecord, NotificationLog）
    │
    └── [LINE Platform]
        LINE Messaging API（当選通知Push）
        LINE Login / LIFF（本人確認・アカウント連携）
```

---

### 全Epicの一覧と完了状態

| Epic | 内容 | 状態 |
|------|------|------|
| Epic 2 | 抽選応募（POST /apps/nk/apply、Customer Upsert） | 完了 |
| Epic 3 | 抽選実行（POST /api/cron/draw、重み付き抽選） | 完了 |
| Epic 4 | 当選通知（LINE優先、Email fallback） | 完了 |
| Epic 5 | 購入制御（Shopify Functions cart validation） | 完了 |
| Epic 6 | 購入記録（orders/paid webhook） | 完了 |
| Epic 7 | ペナルティ・繰り上げ（POST /api/cron/reconcile） | 完了 |
| Epic 8 | Theme/UI調整（メンバーページ拡張、Fragment表示） | 完了 |
| Epic 9 | Weight Scoring（応募・購入によるweight加算） | 完了 |
| Epic 10 | LINE LIFF連携（POST /apps/nk/liff-verify） | 完了 |
| Epic 11 | Fragment（HMAC-SHA256所有権証明） | 完了 |

---

## Part 2: 顧客フロー（エンドユーザー視点）

### 応募フロー

応募にはアカウント登録・ログインは不要です。メールアドレスだけで応募できます。

1. 商品ページ（`/products/<商品スラッグ>`）を開きます。
2. APPLYフォームにメールアドレスを入力します。
3. 「APPLY」ボタンを押します。
4. 成功すると「APPLY:OK」が表示されます。

**ボット対策について**（顧客への説明不要。参考情報として記載）

- フォーム送信後3秒未満の送信はブロックされます。
- 使い捨てメールドメイン（Disposable Email）はブロックされます。
- 同一IPからの大量送信はレートリミットでブロックされます。
- 隠しフィールド（Honeypot）が埋まっている場合はボットとみなします。

**エラーメッセージ対応表**

| エラーコード | 意味 | 顧客への説明 |
|-------------|------|------------|
| `ALREADY_APPLIED` | 同じDropに既に応募済み | すでに応募済みです |
| `BANNED` | permanent_banフラグが付いている | 応募できません（問い合わせを案内） |
| `INVALID_EMAIL` | メール形式が不正または使い捨てメール | メールアドレスを確認してください |
| `RATE_LIMITED` | レートリミット超過 | しばらく待ってから再試行してください |
| `INVALID_DROP` | 商品が存在しない | 管理者に連絡 |

---

### LINE連携フロー

メンバーページ（`/pages/member`）でLINEアカウントを連携できます。連携すると抽選重みが+3加算されます。

1. `/pages/member` を開きます（ログイン必須）。
2. 「VERIFY WITH LINE」ボタンを押します。
3. LINEアプリが起動し、NOSE KNOWSの公式アカウントへの友だち追加画面が表示されます。
4. 「同意する」を選択します。
5. メンバーページに戻り、VERIFIEDと表示されれば連携完了です。

**連携後の変化**

- メンバーページの表示が `VERIFIED` に変わります。
- 次回以降の当選通知がLINEで届きます（メールより優先）。
- 抽選重みが+3加算されます（1回のみ）。

---

### 当選通知

当選後、以下の順序で通知が届きます。

1. **LINEに友だち追加済みの場合:** LINE Push Messageで通知されます。
2. **LINE未連携の場合:** Shopifyのアカウント招待メールが送信されます。
   - 件名: "NOSE KNOWS - Your access is ready"
   - メール本文に購入ページへのリンクが含まれます。

**通知内容**
```
NOSE KNOWS

You have been selected.
Your purchase window expires in 24 hours.

https://noseknows.jp/account/login
```

---

### 購入フロー

当選後、24時間以内に以下の手順で購入してください。

1. 通知に記載のURLからログインします。
2. メンバーページ（`/pages/member`）でDROPセクションを確認します。
3. 商品ページでカートに追加します（ADD TO CART）。
4. カートページで「CHECKOUT」を押します。
5. Shopifyチェックアウト画面で支払いを完了します。

**購入できない場合の理由**

Shopify Functions（cart-checkout-validation）が以下の条件を確認しています。

| 拒否条件 | 表示 |
|---------|------|
| 未ログイン | LOCKED |
| ペナルティ期間中 | LOCKED |
| `purchase_right`が存在しない | LOCKED |
| `purchase_right`の期限切れ（24時間超過） | LOCKED |
| 対象Dropと購入権のDrop IDが不一致 | LOCKED |
| 同一Dropを過去に購入済み（上限1回） | LOCKED |

---

### メンバーページ（/pages/member）

ログイン後に `https://noseknows.jp/pages/member` にアクセスすると、以下の情報が確認できます。

| セクション | 表示内容 | 説明 |
|-----------|---------|------|
| STATUS | ACTIVE / INACTIVE | NK_ACTIVEタグがあればACTIVE |
| RIGHTS | EARLY / LOTTERY | NK_EARLYタグがあればEARLY |
| DROP | 現在のDrop名 | Shopify Shop metafield `nkf.drop_label` の値 |
| APPLY | 応募フォーム | 現在募集中のDropへの応募 |
| VERIFY | LINE連携ボタン | VERIFY WITH LINE / VERIFIED |
| RIGHTS/PURCHASE | 購入権の有無と期限 | `purchase_right` metafieldの値 |
| FRAGMENT | 所有権証明コード | `…a7d3f…` 形式（購入確定後に表示） |
| HISTORY | 応募・購入履歴 | `lottery_applies`、`purchased_drop_ids` |

---

### ペナルティ

当選したが24時間以内に購入しなかった場合、ペナルティが付与されます。

**通常ペナルティ**
- 付与条件: 当選後24時間以内に未購入
- 内容: 次回の抽選から1年間除外
- 対象metafield: `nkf.penalty_until`（日時型）

**永久BAN**
- 付与条件: NK_EARLYタグ保持者（早期アクセス権者）が24時間以内に未購入
- 内容: 永久に抽選対象外
- 対象metafield: `nkf.permanent_ban`（値: `"true"`）
- 手動BANも同じmetafieldで管理します（後述）。

---

## Part 3: 管理者操作（Shopify Admin GUI）

### Drop準備

新しいDropを開始する前に以下の設定を行ってください。

#### 1. 商品を登録する

1. Shopify Admin > Products > Add productを開きます。
2. 商品名・価格・画像を設定します。
3. 商品詳細ページの「Metafields」セクションで以下を設定します。

| metafield | 型 | 設定値の例 | 説明 |
|-----------|-----|---------|------|
| `nkf.is_drop` | boolean | `true` | このDrop商品であることを示すフラグ |
| `nkf.drop_id` | single_line_text | `gid://shopify/Product/12345678` | 商品のGID（App Proxyに渡すID） |

4. Saveを押します。

#### 2. Shop metafieldを設定する

1. Shopify Admin > Settings > Custom data > Shopsを開きます。
2. 以下のmetafieldを設定します。

| metafield key | 型 | 設定値の例 | 説明 |
|--------------|-----|---------|------|
| `nkf.drop_id` | single_line_text | `gid://shopify/Product/12345678` | 現在のDrop商品GID |
| `nkf.drop_label` | single_line_text | `DROP: 01` | メンバーページ・コーナーバーに表示するDrop名 |
| `nkf.drop_at` | date_time | `2026-04-01T20:00:00+09:00` | Drop開始日時 |
| `nkf.lottery_close_at` | date_time | `2026-04-01T19:00:00+09:00` | 応募締め切り日時 |
| `nkf.drop_supply` | integer | `30` | 供給数（参考値。抽選時はquotaで指定） |
| `nkf.purchase_window_hours` | integer | `24` | 購入期限時間（デフォルト24） |
| `nkf.liff_id` | single_line_text | `1234567890-xxxxxxxx` | LINE LIFF App ID |

3. Saveを押します。

---

### Customer Metafield一覧

Shopify Admin > Customers > 顧客詳細ページで確認できます。namespace: `nkf`。

| key | 型 | 説明 | 設定タイミング |
|-----|----|------|-------------|
| `lottery_weight` | number_integer | 抽選重みスコア | 応募・購入・LINE認証時に自動更新 |
| `lottery_applies` | json | 応募履歴（配列） | 応募時・抽選時に自動更新 |
| `purchase_right` | json | 購入権（drop_id + expires_at） | 当選時に付与、購入後に`"null"`に上書き |
| `purchased_drop_ids` | json | 購入済みDrop IDの配列 | 購入確定時（orders/paid webhook）に更新 |
| `ownership_fragment` | single_line_text | Fragment所有権証明コード | 購入確定時に生成 |
| `penalty_until` | date_time | ペナルティ終了日時 | 未購入失効時に設定（1年後） |
| `permanent_ban` | single_line_text | 永久BAN（値: `"true"`） | 手動または早期アクセス者未購入時 |
| `verified` | single_line_text | LINE認証済み（値: `"true"`） | LIFF認証成功時 |
| `line_user_id` | single_line_text | LINEユーザーID | LIFF認証成功時（表示は非公開） |
| `last_purchase_drop_id` | single_line_text | 最後に購入したDrop ID | 購入確定時に更新 |

**`lottery_applies`の構造**

```json
[
  {
    "drop_id": "gid://shopify/Product/12345678",
    "applied_at": "2026-04-01T10:00:00.000Z",
    "status": "pending"
  }
]
```

`status`の値: `pending`（応募済み）、`won`（当選）、`lost`（落選）、`expired`（期限切れ）、`purchased`（購入済み）、`banned`（BAN済み）

**`purchase_right`の構造**

```json
{
  "drop_id": "gid://shopify/Product/12345678",
  "expires_at": "2026-04-02T10:00:00.000Z",
  "quota": 1
}
```

購入後は `"null"` という文字列で上書きされます。

---

### 抽選実行

抽選は curlコマンドで手動実行します。Vercelの環境変数 `CRON_SECRET` が必要です。

#### 基本的な実行（直接quota指定）

```bash
curl -X POST https://noseknows-shopify-app.vercel.app/api/cron/draw \
  -H "Authorization: Bearer <CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "drop_id": "gid://shopify/Product/12345678",
    "quota": 30
  }'
```

#### 偏重配分（Allocation Plan）を使った実行

複数回に分けて当選者を出す場合に使用します。

```bash
# 1日目: allocation_plan=[20,10]のday=1 → 20名当選
curl -X POST https://noseknows-shopify-app.vercel.app/api/cron/draw \
  -H "Authorization: Bearer <CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "drop_id": "gid://shopify/Product/12345678",
    "allocation_plan": [20, 10],
    "day": 1
  }'

# 翌日（繰り上げ後）: day=2 → 10名当選
curl -X POST https://noseknows-shopify-app.vercel.app/api/cron/draw \
  -H "Authorization: Bearer <CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "drop_id": "gid://shopify/Product/12345678",
    "allocation_plan": [20, 10],
    "day": 2
  }'
```

**パラメータ説明**

| パラメータ | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| `drop_id` | string | 必須 | 対象商品のShopify GID（`gid://shopify/Product/<ID>`形式） |
| `quota` | integer | `allocation_plan`がない場合必須 | 当選者数（上限1000） |
| `allocation_plan` | integer[] | オプション | 日別当選数の配列（例: `[20, 10]`） |
| `day` | integer | `allocation_plan`使用時必須 | 実行する日（1始まり） |

**レスポンス例（成功）**

```json
{
  "ok": true,
  "drawId": "clxxx...",
  "dropId": "gid://shopify/Product/12345678",
  "totalApplicants": 150,
  "winnersSelected": 30,
  "losersCount": 120,
  "status": "completed",
  "failedUpdates": 0,
  "notificationsSent": 30,
  "notificationsFailed": 0,
  "notificationsSkipped": 0
}
```

**注意事項**
- 同一 `drop_id` + `day` の組み合わせで二重実行するとHTTP 409（`ALREADY_DRAWN`）が返ります。
- ペナルティ中・BANの顧客は自動的に除外されます。

---

### ペナルティ・繰り上げ処理

当選後24時間を過ぎた未購入者のペナルティ付与と、繰り上げ当選を実行します。

```bash
curl -X POST https://noseknows-shopify-app.vercel.app/api/cron/reconcile \
  -H "Authorization: Bearer <CRON_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "drop_id": "gid://shopify/Product/12345678"
  }'
```

**レスポンス例（成功）**

```json
{
  "ok": true,
  "expiredCount": 3,
  "backfilledCount": 3,
  "notificationsSent": 3,
  "errors": 0
}
```

---

### 注文管理

購入テストや決済確認を行う場合の手順です。

**テスト購入の手順**

1. Shopify Admin > Orders を開きます。
2. テスト注文を選択します。
3. 右上の「More actions」>「Mark as paid」をクリックします。
4. 「Mark as paid」で確定します。
5. これにより `orders/paid` webhookが発火し、購入記録・Fragment発行・NK_EARLYタグ付与が実行されます。

---

### 手動BAN操作

不正な顧客を永久に抽選対象外にする場合の手順です。

1. Shopify Admin > Customers で対象顧客を開きます。
2. Metafieldsセクションを下にスクロールします。
3. `nkf.permanent_ban` の値を `true` に設定します。
4. Saveを押します。

BANを解除する場合は値を削除（空白）にしてSaveします。

---

## Part 4: LINE連携設定

### LINE Developer Console設定手順

新しくLINE連携を設定する場合、または設定の確認・変更を行う場合の手順です。

#### 1. LINE Developerアカウントの準備

1. [LINE Developers Console](https://developers.line.biz/console/) にアクセスします。
2. NOSE KNOWSのLINEアカウントでログインします。
3. プロバイダー（Provider）一覧からNOSE KNOWSのプロバイダーを選択します。

#### 2. LINE Login Channelの確認

1. Channelsタブで「LINE Login」タイプのChannelを選択します。
2. 「Basic settings」で `Channel ID` を確認します。
   - この値が環境変数 `LINE_CHANNEL_ID` に設定するものです。

#### 3. LIFF Appの設定

1. LINE Login Channelの「LIFF」タブを開きます。
2. 既存のLIFF Appを選択するか、「Add」で新規作成します。
3. 以下を設定します。

| 項目 | 設定値 |
|------|-------|
| LIFF app name | NOSE KNOWS Verify |
| Size | Full |
| Endpoint URL | `https://noseknows.jp/pages/member` |
| Scope | `profile`, `openid` |
| Add friend option | On (Aggressive) |
| Scan QR | Off |

4. 「Update」を押します。
5. 生成された **LIFF ID**（例: `1234567890-xxxxxxxx`）をメモします。

#### 4. LIFF IDをShopifyに設定

1. Shopify Admin > Settings > Custom data > Shopsを開きます。
2. `nkf.liff_id` に上記のLIFF IDを設定します。
3. Saveを押します。

#### 5. Messaging APIの設定

1. Channelsタブで「Messaging API」タイプのChannelを選択します。
2. 「Messaging API」タブで `Channel access token` を発行します。
3. 「Issue」を押して発行し、コピーします。
   - この値が環境変数 `LINE_MESSAGING_TOKEN` に設定するものです。

---

### 本番公開手順

LIFF AppのステータスはデフォルトでDevelopingです。本番環境に公開する手順は以下のとおりです。

1. LINE Developers Console > LINE Login Channel > LIFF タブを開きます。
2. 対象のLIFF Appの「...」メニューを開きます。
3. 「Publish」を選択します。
4. 確認ダイアログで「Publish」を押します。

**注意:** Developingステータスの場合、Testerとして登録されたLINEアカウントのみがLIFF機能を使用できます。本番公開するまで一般ユーザーはVerify機能を利用できません。

---

### LINE Messaging APIの料金

| プラン | 月額 | 無料メッセージ数 |
|-------|------|--------------|
| フリープラン | 0円 | 200通/月 |
| ライトプラン | 5,000円 | 1,000通/月 |

NOSE KNOWSのDropは月1〜2回、当選者数は数十名程度を想定しています。フリープランの200通/月で十分な場合がほとんどです。Drop規模が拡大した場合はライトプランへの移行を検討してください。

---

### テスト時の注意

開発中（Developingステータス）のLIFF Appをテストする場合は以下の設定が必要です。

1. LINE Developers Console > LINE Login Channel > Basic settings タブを開きます。
2. 「Tester」セクションで「Add」を押します。
3. テストするLINEアカウントのLine IDを入力します。
4. テスターとして追加されたアカウントはLIFF機能を使用できます。

**テスターは必ずNOSE KNOWSの公式LINEアカウントを友だち追加する必要があります。** 友だち追加がないとLINE Push Messageが届きません。

---

### LINE LIFF関連の既知の問題

| 問題 | 原因 | 対処法 |
|------|------|-------|
| Verifyボタンを押してもVERIFIEDにならない | LIFF AppがDevelopingステータスでTesterに未登録 | TesterにLINEアカウントを追加する |
| `INVALID_TOKEN`エラー | LINE_CHANNEL_IDに改行が混入している | `printf`で環境変数を設定し直す |
| `aud mismatch`エラー | LINE APIがaud値を数値で返している | コード側で`String()`比較済み（正常動作） |

---

## Part 5: Weight Scoring（抽選重み付け）

### 概要

抽選では各応募者に「weight（重み）」が付与されており、weightが高いほど当選確率が上がります。weight=0でも最低weight=1として計算されます。

---

### 加算ルール一覧

| ルールID | 発動条件 | 加算値 | 実装場所 |
|---------|---------|-------|---------|
| T9-1 | 初回応募（新規顧客作成時） | +1 | `customer-upsert.server.ts: createCustomer` |
| T9-2 | NK_WAITLISTタグ保持者の初回応募 | +2（T9-1の代わり） | `apps.nk.apply.tsx: action` |
| T9-3 | 既存顧客の初回応募 | +1 | `apps.nk.apply.tsx: action` |
| T9-4 | LINE認証（LIFF Verify）成功 | +3 | `apps.nk.liff-verify.tsx: setVerifiedMetafields` |
| T9-5 | 初回購入 | +4 | `purchase-record.server.ts: calculatePurchaseWeightBonus` |
| T9-6 | 購入権有効期限内（24h以内）の購入 | +2 | `purchase-record.server.ts: calculatePurchaseWeightBonus` |
| T9-7 | 異なるDrop購入（2回目・3回目） | +1（最大+2） | `purchase-record.server.ts: calculatePurchaseWeightBonus` |

**補足説明**

- T9-1とT9-2は排他的です。NK_WAITLISTタグがある場合は+2、ない場合は+1が適用されます。
- T9-6は「購入権が有効な状態で購入した」ことをcart validationが保証します。期限切れ状態では購入不可のため、必ず+2が加算されます。
- T9-7は購入済みのDropが1件または2件の場合に加算されます（3件以上は加算なし）。

---

### 減算ルール

現時点では自動的な減算ルールはありません。ペナルティはweightを直接減算するのではなく、抽選対象から除外する方式です。

---

### 顧客のweight確認方法

1. Shopify Admin > Customers で対象顧客を開きます。
2. Metafieldsセクションをスクロールします。
3. `nkf.lottery_weight`の値を確認します。

---

## Part 6: Fragment（所有権証明）

### 仕組み

FragmentはHMAC-SHA256を使って生成される、不可逆・ユニークな所有権証明コードです。

**生成アルゴリズム**

1. `customer_id + ":" + order_id + ":" + timestamp` をペイロードとして構築します。
2. 環境変数 `FRAGMENT_SECRET` をキーとしてHMAC-SHA256を計算します。
3. 64桁のhex文字列から、ランダムな開始位置でランダムな長さ（5〜8文字）を切り出します。
4. Unicode省略記号（`…`）で前後を囲み、`…a7d3f…` 形式にします。

**特徴**

- **不可逆:** 元のcustomer_id・order_idを逆算することはできません。
- **再生成不可:** タイムスタンプとランダム要素が含まれるため、同じ入力でも毎回異なる値が生成されます。
- **一意性:** FRAGMENT_SECRETが外部に漏れない限り、偽造は不可能です。

---

### 生成タイミング

`orders/paid` webhookが発火したとき（注文が支払い済みになったとき）に自動生成されます。

生成フロー:
1. Shopifyが `orders/paid` イベントを発火します。
2. Vercel Functions の `/webhooks/orders.paid` ハンドラが受信します。
3. 顧客の `purchase_right` を検証します（有効なDrop IDと一致するか）。
4. `generateOwnershipFragment(customerId, orderId)` を呼び出します。
5. 生成されたFragmentを `nkf.ownership_fragment` metafieldに保存します。

---

### 確認方法

**顧客側（エンドユーザー）**
- メンバーページ（`/pages/member`）のFRAGMENTセクションに表示されます。
- 例: `…a7d3f…`

**管理者側**
- Shopify Admin > Customers > 顧客詳細 > Metafields > `nkf.ownership_fragment` で確認できます。

---

## Part 7: デプロイ・環境設定

### Vercel環境変数一覧

Vercel Dashboardで設定する環境変数の一覧です。本番環境（Production）に設定してください。

| 変数名 | 説明 | 例 |
|-------|------|-----|
| `SHOPIFY_API_KEY` | Shopify App Client ID | `c3793dec7ed0befb5dbe251543e25a00` |
| `SHOPIFY_API_SECRET` | Shopify App Client Secret | Shopify Partnersで確認 |
| `SHOPIFY_APP_URL` | VercelデプロイURL | `https://noseknows-shopify-app.vercel.app` |
| `DATABASE_URL` | Neon PostgreSQL接続文字列 | `postgresql://...` |
| `SHOP_DOMAIN` | ストアのmyshopifyドメイン | `nwc9sc-8w.myshopify.com` |
| `CRON_SECRET` | Cronジョブ認証用シークレット | ランダムな文字列（32文字以上推奨） |
| `FRAGMENT_SECRET` | Fragment生成用HMACシークレット | ランダムな文字列（32文字以上推奨） |
| `LINE_CHANNEL_ID` | LINE Login Channel ID | `1234567890` |
| `LINE_MESSAGING_TOKEN` | LINE Messaging API Channel Access Token | `eyJ...` |

**重要: 環境変数設定時の注意**

`echo "value" | vercel env add` コマンドを使うと末尾に改行（`\n`）が混入します。必ず以下のように `printf` を使ってください。

```bash
printf "your-secret-value" | vercel env add CRON_SECRET production
printf "your-secret-value" | vercel env add FRAGMENT_SECRET production
printf "your-line-channel-id" | vercel env add LINE_CHANNEL_ID production
printf "your-line-token" | vercel env add LINE_MESSAGING_TOKEN production
```

---

### デプロイ手順

#### アプリ（Vercel）のデプロイ

```bash
cd noseknows-app
vercel --prod
```

**ビルドキャッシュの問題が発生した場合**

```bash
vercel --prod --force
```

#### テーマのデプロイ

テーマはmasterブランチへのpushで自動デプロイされます。

```bash
cd noseknows-shopifytheme
git add .
git commit -m "feat: ..."
git push origin master
```

---

### Shopify App Deploy

Shopify Functions（cart-checkout-validation）の変更や、`shopify.app.toml` の変更を反映する場合に実行します。

```bash
cd noseknows-app
shopify app deploy
```

**実行前の確認事項**

- `shopify.app.toml` の `api_version` が最新安定版であることを確認してください。
- Extensions（`extensions/cart-checkout-validation/`）の `api_version` も確認してください。

**デプロイ対象のApp ID:** `noseknows-app-7`

---

### DB（Neon PostgreSQL）

#### 本番DBへのマイグレーション

```bash
cd noseknows-app
DATABASE_URL="<本番接続文字列>" npx prisma migrate deploy
```

#### Prismaスキーマの確認

```bash
cat prisma/schema.prisma
```

**テーブル一覧**

| テーブル | 説明 |
|---------|------|
| `Session` | Shopify Appセッション（自動管理） |
| `LotteryApply` | 抽選応募レコード（dropId, shopifyCustomerId, email, status） |
| `LotteryDraw` | 抽選実行の監査レコード（dropId, day, quotaRequested, winnersSelected） |
| `PurchaseRecord` | 購入記録（shopifyCustomerId, shopifyOrderId, dropId） |
| `NotificationLog` | 通知送信ログ（shopifyCustomerId, notificationType, status） |
| `RateLimit` | レートリミットカウンター（key, count, windowStart） |

---

## Part 8: トラブルシューティング

### よくあるエラーと対処法

#### 抽選実行時: `INVALID_DROP_ID`

**原因:** `drop_id` パラメータの形式が不正、または商品が存在しない。

**対処:**
- `drop_id` は `gid://shopify/Product/<数字>` 形式であることを確認してください。
- Shopify Admin > Products で商品が公開状態（Active）であることを確認してください。

---

#### 抽選実行時: `ALREADY_DRAWN` (HTTP 409)

**原因:** 同一 `drop_id` + `day` で既に抽選を実行済みです。

**対処:**
- 意図せず実行した場合は、そのまま問題ありません。
- 再実行が必要な場合は、開発者にDBのレコード削除を依頼してください。

---

#### 抽選実行後: `failedUpdates` が1以上

**原因:** 一部の顧客のShopify metafield更新が失敗しました。metafield型の不一致が最も一般的な原因です。

**対処:**
1. Vercelログを確認します（後述）。
2. Shopify Admin > Settings > Custom data > Customer metafield definitionsを開きます。
3. 以下のmetafieldの型を確認します。

| key | 正しい型 |
|-----|---------|
| `lottery_applies` | json |
| `purchase_right` | json |
| `purchased_drop_ids` | json |
| `penalty_until` | date_time |
| `lottery_weight` | number_integer |
| `permanent_ban` | single_line_text_field |
| `verified` | single_line_text_field |
| `line_user_id` | single_line_text_field |
| `ownership_fragment` | single_line_text_field |

---

#### 購入時: カートにADD TO CARTできない / LOCKEDと表示される

**原因と確認手順:**

1. 顧客がログインしているか確認します。
2. Shopify Admin > Customers で顧客の `nkf.purchase_right` metafieldを確認します。
   - 値が `"null"` または空の場合は購入権がありません。当選済みかどうかを確認してください。
   - 値に `expires_at` があり、現在時刻を過ぎている場合は期限切れです。reconcileを実行してください。
3. `nkf.penalty_until` が現在時刻より先の日時の場合はペナルティ期間中です。

---

#### LINE認証時: VERIFIEDにならない

**確認手順:**

1. Vercelログを確認します。`[liff-verify]` プレフィックスのログを探してください。
2. `INVALID_TOKEN` の場合: LINE_CHANNEL_IDが正しく設定されているか確認します。改行混入の可能性があります。
3. LIFF AppがDevelopingステータスの場合: テスターに顧客のLINEアカウントを追加してください。
4. 顧客がNOSE KNOWSのLINE公式アカウントを友だち追加しているか確認してください。

---

### Vercelログの確認方法

```bash
npx vercel logs noseknows-shopify-app.vercel.app --no-follow --json
```

**注意:** `--no-follow` を省略するとストリームモードでハングします。

フィルタリング例（最近1時間のエラーを確認）:

```bash
npx vercel logs noseknows-shopify-app.vercel.app --no-follow --json 2>&1 | \
  grep '"level":"error"' | \
  tail -20
```

---

### metafield型の不一致問題

Shopify Admin側のmetafield定義の型と、APIコード側の `type` パラメータが一致しない場合、以下のエラーが発生します。

```
Type 'json' must be consistent with the definition's type: 'single_line_text_field'
```

このエラーが発生すると、同一 `metafieldsSet` mutation内の**全metafield更新が失敗**します。

**対処手順:**

1. Shopify Admin > Settings > Custom data > Customers を開きます。
2. 問題のあるmetafieldを探します。
3. 顧客数が0の場合は型を変更できます。顧客がいる場合は開発者に相談してください。

---

### Shopify Functionsが動作しない（購入制御が機能しない）

**確認手順:**

1. `shopify app deploy` が正常に完了しているか確認します。
2. Shopify Admin > Settings > Apps > NOSE KNOWS App でFunctionsが有効になっているか確認します。
3. `_nk_now` の値が正しいか確認します（テーマ側のcart.liquidで注入されます）。

---

## Part 9: APIリファレンス

### 共通仕様

- **Base URL:** `https://noseknows.jp/apps/nk/` （App Proxy経由）または `https://noseknows-shopify-app.vercel.app/`
- **App Proxy エンドポイント:** Shopify App Proxyが署名を検証します。テーマから呼び出す場合に使用します。
- **Cron エンドポイント:** `Authorization: Bearer <CRON_SECRET>` ヘッダーが必要です。
- **レスポンス形式:** すべてJSON。

---

### POST /apps/nk/apply（抽選応募）

**URL:** `https://noseknows.jp/apps/nk/apply`（App Proxy経由）

**認証:** Shopify App Proxy署名（自動）

**リクエストボディ**

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| `email` | string | 必須 | 応募者のメールアドレス |
| `drop_id` | string | 必須 | 対象商品のGID（`gid://shopify/Product/<ID>`） |
| `hp_field` | string | オプション | ハニーポットフィールド（値があればボットと判断） |
| `_t` | number | オプション | フォーム表示時のUnixタイムスタンプ（秒）。3秒未満はブロック |

**レスポンス（常にHTTP 200）**

| ケース | レスポンス |
|--------|---------|
| 成功 | `{"ok": true, "status": "applied", "message": "APPLY:OK"}` |
| BANされている | `{"ok": false, "error": "BANNED"}` |
| 既に応募済み | `{"ok": false, "error": "ALREADY_APPLIED"}` |
| メール不正 | `{"ok": false, "error": "INVALID_EMAIL"}` |
| Drop不正 | `{"ok": false, "error": "INVALID_DROP"}` |
| レートリミット | `{"ok": false, "error": "RATE_LIMITED"}` |

---

### GET /apps/nk/status（ステータス確認）

**URL:** `https://noseknows.jp/apps/nk/status`（App Proxy経由）

**認証:** Shopify App Proxy署名（自動）。ログイン済み顧客の場合、App Proxyが `logged_in_customer_id` クエリパラメータを自動付与します。

**レスポンス例（ログイン済み、当選済み）**

```json
{
  "ok": true,
  "applies": [
    {
      "drop_id": "gid://shopify/Product/12345678",
      "applied_at": "2026-04-01T10:00:00.000Z",
      "status": "won"
    }
  ],
  "fragment": "…a7d3f…",
  "purchased_drop_ids": ["gid://shopify/Product/12345678"],
  "purchase_right": {
    "drop_id": "gid://shopify/Product/12345678",
    "expires_at": "2026-04-02T10:00:00.000Z",
    "quota": 1
  },
  "penalty_until": null,
  "tags": ["NK_ACTIVE", "NK_EARLY"],
  "verified": true,
  "has_line": true
}
```

**レスポンスフィールド説明**

| フィールド | 型 | 説明 |
|-----------|-----|------|
| `ok` | boolean | リクエスト成功可否 |
| `applies` | array | 応募履歴（`lottery_applies` metafield） |
| `fragment` | string \| null | Fragment所有権証明コード |
| `purchased_drop_ids` | array | 購入済みDrop IDの配列 |
| `purchase_right` | object \| null | 購入権（有効期限付き） |
| `penalty_until` | string \| null | ペナルティ終了日時（ISO 8601） |
| `tags` | array | Shopify顧客タグの配列 |
| `verified` | boolean | LINE認証済みかどうか |
| `has_line` | boolean | LINE連携済みかどうか（line_user_id存在確認のみ、実値は非公開） |

---

### POST /apps/nk/liff-verify（LINE認証）

**URL:** `https://noseknows.jp/apps/nk/liff-verify`（App Proxy経由）

**認証:** Shopify App Proxy署名（自動）。ログイン必須（`logged_in_customer_id` が必要）。

**リクエストボディ**

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| `id_token` | string | 必須 | `liff.getIDToken()` で取得したLINE IDトークン |

**処理内容**

1. LINE Platform API（`https://api.line.me/oauth2/v2.1/verify`）でトークン検証します。
2. `aud` クレームが `LINE_CHANNEL_ID` と一致するか確認します。
3. 顧客に `nkf.verified = "true"`、`nkf.line_user_id`、`nkf.lottery_weight + 3` を設定します。
4. 冪等性: 既にverified済みの場合は `ALREADY_VERIFIED` を返して重複加算を防ぎます。

**レスポンス（常にHTTP 200）**

| ケース | レスポンス |
|--------|---------|
| 成功 | `{"ok": true, "verified": true}` |
| 既にVerified | `{"ok": true, "verified": true, "message": "ALREADY_VERIFIED"}` |
| 未ログイン | `{"ok": false, "error": "NOT_LOGGED_IN"}` |
| トークン不正 | `{"ok": false, "error": "INVALID_TOKEN"}` |
| レートリミット | `{"ok": false, "error": "RATE_LIMITED"}` |

---

### POST /api/cron/draw（抽選実行）

**URL:** `https://noseknows-shopify-app.vercel.app/api/cron/draw`

**認証:** `Authorization: Bearer <CRON_SECRET>` ヘッダーが必須。

**リクエストボディ**（Part 3の「抽選実行」セクションを参照）

**処理内容**

1. `drop_id` に対するDBの `pending` 応募レコードを取得します。
2. Shopifyから顧客metafield（weight、ban状態、penalty）を一括取得します。
3. BAN・ペナルティ中の顧客を除外します。
4. 重み付きランダム抽選で `quota` 名を選出します（`crypto.getRandomValues` 使用）。
5. 当選者にDB更新・Shopify metafield更新・`NK_INVITE_READY` タグ付与・`purchase_right` 設定を行います。
6. 当選通知を送信します（LINE優先、Emailフォールバック）。
7. 落選者のDB・Shopify metafieldを更新します。

**HTTPステータスコード**

| コード | 意味 |
|-------|------|
| 200 | 成功 |
| 400 | リクエスト不正（INVALID_DROP_ID、INVALID_QUOTA等） |
| 401 | 認証失敗（CRON_SECRET不一致） |
| 409 | 既に抽選済み（ALREADY_DRAWN） |
| 500 | 内部エラー |

---

### POST /api/cron/reconcile（ペナルティ・繰り上げ）

**URL:** `https://noseknows-shopify-app.vercel.app/api/cron/reconcile`

**認証:** `Authorization: Bearer <CRON_SECRET>` ヘッダーが必須。

**リクエストボディ**

| フィールド | 型 | 必須 | 説明 |
|-----------|-----|------|------|
| `drop_id` | string | 必須 | 対象商品のGID |

**処理内容**

1. 24時間以上前に抽選が実行されたDropで、`won` ステータスのまま購入記録がない顧客を特定します。
2. 各顧客に失効処理を実行します。
   - `nkf.purchase_right` を `"null"` に設定します。
   - `nkf.penalty_until` を1年後に設定します。
   - `nkf.lottery_applies` の該当エントリのstatusを `"expired"` に更新します。
   - DBの `LotteryApply.status` を `"expired"` に更新します。
3. 失効した枠数ぶん、落選者プールから繰り上げ当選者を選出します（重み付き抽選）。
4. 繰り上げ当選者に通知を送信します。

**HTTPステータスコード**

| コード | 意味 |
|-------|------|
| 200 | 成功（expiredCount=0でも成功） |
| 400 | リクエスト不正 |
| 401 | 認証失敗 |
| 500 | 内部エラー |

---

### webhooks/orders.paid（購入記録・Fragment生成）

**URL:** `https://noseknows-shopify-app.vercel.app/webhooks/orders.paid`

**認証:** Shopify HMAC検証（自動）。Shopifyが自動でリクエストに署名を付与します。

**処理内容**

1. 注文の顧客IDとライン商品を取得します。
2. 顧客の `nkf.purchase_right` を取得してカート内商品と一致するか確認します。
3. `PurchaseRecord` をDBに作成します（`shopifyOrderId` の重複はスキップ）。
4. 以下のmetafieldを一括更新します。
   - `nkf.purchased_drop_ids`: 購入済みDrop IDを追加します。
   - `nkf.ownership_fragment`: Fragmentを生成して保存します。
   - `nkf.purchase_right`: `"null"` で上書きします（購入権を消費）。
   - `nkf.lottery_applies`: 該当エントリのstatusを `"purchased"` に更新します。
   - `nkf.lottery_weight`: weight bonusを加算します（T9-5/T9-6/T9-7）。
   - `nkf.last_purchase_drop_id`: 最新の購入Drop IDを更新します。
5. `NK_EARLY` タグを付与します。

**レスポンス:** 常にHTTP 200（Shopifyがエラー時にリトライするため）。

**weight bonusの計算**

| 条件 | 加算値 |
|------|-------|
| 初回購入（購入済みDrop IDが0件） | +4 |
| 購入権有効期限内の購入（常に該当） | +2 |
| 2回目の異なるDrop購入 | +1 |
| 3回目の異なるDrop購入 | +1 |

---

---

## Appendix: 本番移行チェックリスト

テスト環境から本番運用に切り替える際に、クライアント側で対応が必要な項目の一覧です。

### A. LINE連携（クライアント対応必須）

| # | 作業 | 担当 | 状態 |
|---|------|------|------|
| 1 | LINE Login Channelを「公開」ステータスに変更 | クライアント | 未対応（現在: 開発中） |
| 2 | 本番用LINE Login Channel作成（現在はテスト用「NOSE KNOWS Test」） | クライアント | 未対応 |
| 3 | 本番用Messaging API Channel作成（テスト用「NOSEKNOWS test」を本番に転用 or 新規作成） | クライアント | 未対応 |
| 4 | LIFF App名を本番用に変更（現在: 「NOSE KNOWS TESTapp」） | クライアント | 未対応 |
| 5 | LIFF Endpoint URLの確認（現在: `https://noseknows.jp/pages/member`） | 開発者 | 設定済み |
| 6 | 友だち追加オプション: On (Normal) を確認 | 開発者 | 設定済み |

**手順（本番Channel作成時）:**
1. LINE Developer Console → NOSEKNOWSプロバイダー内で新規LINE Loginチャネルを作成
2. チャネル名: `NOSE KNOWS`（ブランド名）
3. LIFF Appを追加（Endpoint URL: `https://noseknows.jp/pages/member`、Scope: openid, profile、友だち追加: On Normal）
4. チャネルステータスを「公開」に変更
5. Messaging APIチャネルも同様に本番用を作成し、Long-lived Channel Access Tokenを発行
6. 開発者に以下の値を共有:
   - LINE Login Channel ID
   - LINE Login Channel Secret
   - LIFF ID
   - Messaging API Channel Access Token
7. 開発者がVercel環境変数を更新 → 再デプロイ
8. Shopify Admin → Shop metafield `nkf.liff_id` の値を新しいLIFF IDに更新

### B. テスト環境で変更済みの設定（要確認・復元）

以下はテスト中に設定・変更した項目です。本番運用前に確認してください。

| # | 項目 | 現在の状態 | 本番での対応 |
|---|------|-----------|------------|
| 1 | Cash on Delivery (COD) 支払い方法 | 有効化済み（テスト購入用に追加） | **テスト後に無効化してください**（Settings → Payments → Manual payment methods → COD削除） |
| 2 | テスト注文 #910019 | Paid状態 | アーカイブまたはキャンセル処理してください |
| 3 | テスト顧客 i@sutobu000.com | NK_EARLY, NK_ACTIVE, verified=true, fragment設定済み | テストデータとして残すか、metafieldをリセットするか判断してください |
| 4 | テスト顧客 mrsm1128yzyz@gmail.com | pending apply残存の可能性 | 不要であればCustomerを削除またはapplyをクリーンアップ |
| 5 | LINE Developer Console Tester設定 | キドユウタのLINEアカウントをTesterとして追加 | 本番公開後は不要（全ユーザーがアクセス可能になるため） |

### C. Shopify Admin Metafield定義（設定済み確認）

以下のmetafield定義がShopify Admin → Settings → Custom dataに存在し、正しい型・Storefront Read設定になっていることを確認してください。

**Customer metafields:**

| Key | Type | Storefront Read | 確認 |
|-----|------|----------------|------|
| `nkf.lottery_weight` | Integer | OFF | |
| `nkf.lottery_applies` | JSON | OFF | |
| `nkf.verified` | Single line text | **ON** | |
| `nkf.line_user_id` | Single line text | OFF | |
| `nkf.purchase_right` | JSON | OFF | |
| `nkf.purchased_drop_ids` | JSON | OFF | |
| `nkf.ownership_fragment` | Single line text | ON | |
| `nkf.penalty_until` | Date and time | OFF | |
| `nkf.permanent_ban` | True or false | OFF | |

**Shop metafields:**

| Key | Type | Storefront Read | 値 |
|-----|------|----------------|-----|
| `nkf.liff_id` | Single line text | **ON** | （LIFF IDを設定） |
| `nkf.drop_label` | Single line text | ON | （現在のDrop名） |
| `nkf.drop_id` | Single line text | ON | （現在のDrop商品GID） |

### D. Vercel環境変数（設定済み確認）

| 変数 | 用途 | 確認 |
|------|------|------|
| `LINE_CHANNEL_ID` | LINE Login Channel ID | 本番Channel作成時に更新 |
| `LINE_CHANNEL_SECRET` | LINE Login Channel Secret | 本番Channel作成時に更新 |
| `LIFF_ID` | LIFF App ID | 本番LIFF作成時に更新 |
| `LINE_MESSAGING_TOKEN` | Messaging API Token (長期) | 本番Channel作成時に更新 |
| `CRON_SECRET` | 抽選/reconcile API認証 | 設定済み |
| `SHOP_DOMAIN` | Shopify myshopifyドメイン | 設定済み |
| `FRAGMENT_SECRET` | Fragment HMAC鍵 | 設定済み |

> **重要:** Vercel環境変数を更新した後は必ず `vercel --prod` で再デプロイしてください。また `echo` ではなく `printf` を使って設定すること（末尾改行混入防止）。

---

*本マニュアルはNOSE KNOWSシステムのEpic 2〜11の実装に基づき作成されています。*
*システムに変更があった場合は本ドキュメントを更新してください。*
