# notion-gcal-sync-for-distribution

Notion データベースと Google Calendar を **双方向で自動同期** するシステムです。  
Google Cloud Run 上で動作し、Firestore で同期状態を管理します。

## 特徴

- **双方向同期**: Notion → Google Calendar / Google Calendar → Notion の両方向をサポート
- **単一イベント方式**: Notion タスク 1 件につき Google Calendar イベント 1 件（複数担当でも 1 つのイベント）
- **attendees 招待**: 担当者全員をイベントの参加者（attendees）として招待、Google Meet リンク自動生成
- **decline = 担当外し**: カレンダーで不参加にすると Notion の担当者から除外（タスク自体は削除されない）
- **繰り返しイベント対応**: Google Calendar の繰り返しイベントの各インスタンスを個別の Notion タスクとして同期
- **ループ防止**: Firestore の同期フラグと時間差チェックにより無限ループを防止
- **Firestore 永続化**: 同期状態・マッピング情報をすべて Firestore で管理

## アーキテクチャ

```mermaid
graph LR
    subgraph notion [Notion]
        NotionDB["Notion Database"]
    end

    subgraph cloudrun [Cloud Run Services]
        NW["notionwebhook"]
        CP["calendarpush"]
        RW["renewwatch"]
    end

    subgraph google [Google]
        GCal["Google Calendar"]
        FS["Firestore"]
    end

    subgraph scheduler [Cloud Scheduler]
        CS["Cron Job"]
    end

    NotionDB -->|"Webhook"| NW
    NW -->|"Create/Update/Delete"| GCal
    GCal -->|"Push Notification"| CP
    CP -->|"Create/Update/Delete"| NotionDB
    CS -->|"POST /renew-watch"| RW
    RW -->|"events.watch"| GCal

    NW --> FS
    CP --> FS
    RW --> FS
```

すべてのサービスは **同一コードベース** からデプロイされます。Cloud Run のサービス名で動作を自動判別します。

## 前提条件

- **Google Cloud Platform** アカウント（課金有効化済み）
- **Google Workspace** 環境（ドメインワイド委任が必要）
- **Notion** Integration（Internal Integration Token）
- Node.js 20+

## セットアップ

### 1. GCP プロジェクトの準備

```bash
# プロジェクト作成（既存プロジェクトを使う場合はスキップ）
gcloud projects create YOUR_PROJECT_ID

# 必要な API を有効化
gcloud services enable \
  run.googleapis.com \
  firestore.googleapis.com \
  secretmanager.googleapis.com \
  calendar-json.googleapis.com \
  admin.googleapis.com \
  --project=YOUR_PROJECT_ID
```

### 2. Firestore のセットアップ

GCP コンソールで Firestore を **Native モード** で作成してください。  
コレクションは自動作成されるため、手動での作成は不要です。

| コレクション | 用途 |
|---|---|
| `pageMappings` | Notion ページ ID → Google イベント ID のマッピング |
| `icalUidMappings` | iCalUID → Notion ページ ID の逆引きインデックス |
| `instanceMappings` | 繰り返しインスタンスキー → Notion ページ ID の逆引き |
| `userSyncState` | ユーザーごとの syncToken |
| `watchChannels` | Watch channel 情報 |

### 3. サービスアカウントの設定

```bash
# サービスアカウント作成
gcloud iam service-accounts create notion-gcal-sync \
  --display-name="Notion-GCal Sync" \
  --project=YOUR_PROJECT_ID

# キーを生成
gcloud iam service-accounts keys create sa-key.json \
  --iam-account=notion-gcal-sync@YOUR_PROJECT_ID.iam.gserviceaccount.com
```

**Google Workspace 管理コンソール** でドメインワイド委任を設定：
1. [管理コンソール](https://admin.google.com/) → セキュリティ → API の制御 → ドメイン全体の委任
2. サービスアカウントのクライアント ID を登録
3. 以下のスコープを許可：
   - `https://www.googleapis.com/auth/calendar`
   - `https://www.googleapis.com/auth/admin.directory.user.readonly`

### 4. Secret Manager にシークレットを登録

```bash
# Notion API トークン
echo -n "secret_YOUR_NOTION_TOKEN" | \
  gcloud secrets create notion-token --data-file=- --project=YOUR_PROJECT_ID

# サービスアカウントキー
gcloud secrets create sa-key \
  --data-file=sa-key.json --project=YOUR_PROJECT_ID
```

### 5. Notion Integration の設定

1. [Notion Integrations](https://www.notion.so/my-integrations) で Internal Integration を作成
2. 対象データベースに Integration を接続
3. Webhook URL を設定（Cloud Run デプロイ後に取得）
   - イベント: `page.created`, `page.properties_updated`, `page.deleted`

### 6. ビルドとデプロイ

```bash
# 依存関係インストール
npm install

# ビルド
npm run build

# Cloud Run へデプロイ（3 サービス）
gcloud run deploy notionwebhook \
  --source . \
  --region asia-northeast1 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=YOUR_PROJECT_ID,NOTION_DB_ID=YOUR_DB_ID,NOTION_VERIFICATION_TOKEN=YOUR_TOKEN,ADMIN_EMAIL=admin@yourdomain.com,WORKSPACE_DOMAIN=yourdomain.com" \
  --project=YOUR_PROJECT_ID

gcloud run deploy calendarpush \
  --source . \
  --region asia-northeast1 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=YOUR_PROJECT_ID,NOTION_DB_ID=YOUR_DB_ID,ADMIN_EMAIL=admin@yourdomain.com,WORKSPACE_DOMAIN=yourdomain.com" \
  --project=YOUR_PROJECT_ID

gcloud run deploy renewwatch \
  --source . \
  --region asia-northeast1 \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=YOUR_PROJECT_ID,ADMIN_EMAIL=admin@yourdomain.com,WORKSPACE_DOMAIN=yourdomain.com,CAL_PUSH_URL=https://calendarpush-xxx.run.app" \
  --project=YOUR_PROJECT_ID
```

### 7. Cloud Scheduler の設定

renewwatch を定期実行するために Cloud Scheduler を設定：

```bash
gcloud scheduler jobs create http renew-watch-job \
  --schedule="0 */6 * * *" \
  --uri="https://renewwatch-xxx.run.app/" \
  --http-method=POST \
  --oidc-service-account-email=notion-gcal-sync@YOUR_PROJECT_ID.iam.gserviceaccount.com \
  --location=asia-northeast1 \
  --project=YOUR_PROJECT_ID
```

## 環境変数

| 変数名 | 必須 | 説明 | 例 |
|---|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | Yes | GCP プロジェクト ID | `my-project-id` |
| `NOTION_DB_ID` | Yes | 同期対象の Notion データベース ID | `c9d47510...` |
| `NOTION_VERIFICATION_TOKEN` | Yes | Notion Webhook 検証トークン | `secret_...` |
| `ADMIN_EMAIL` | Yes | Google Workspace 管理者メール | `admin@yourdomain.com` |
| `WORKSPACE_DOMAIN` | Yes | Google Workspace ドメイン | `yourdomain.com` |
| `CAL_PUSH_URL` | Yes* | calendarpush サービスの URL（renewwatch で必要） | `https://calendarpush-xxx.run.app` |
| `SYSTEM_START_TIME` | No | 同期対象の基準日時（これ以前のデータは無視） | `2025-01-01T00:00:00Z` |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | No | SA キー JSON（Secret Manager を使わない場合） | `{"client_email":...}` |
| `NOTION_API_KEY` / `NOTION_TOKEN` | No | Notion トークン（Secret Manager を使わない場合） | `secret_...` |
| `PORT` | No | サーバーポート（デフォルト: 8080） | `8080` |

## Notion データベースの必須プロパティ

同期対象の Notion データベースには以下のプロパティが必要です：

| プロパティ名 | 型 | 説明 |
|---|---|---|
| `Name` | Title | タスク名（Google Calendar のイベントタイトルと同期） |
| `日付` | Date | 日時（Google Calendar のイベント日時と同期） |
| `担当` | People | 担当者（Google Calendar の attendees と同期） |
| `GoogleEventIDs` | Rich Text | 同期用の内部 ID（自動設定、手動編集不要） |
| `meet_URL` | URL | Google Meet リンク（自動設定） |
| `last_synced` | Date | 最終同期日時（オプション） |

> **Note**: プロパティ名（`日付`、`担当` など）はハードコードされています。異なる名前を使用する場合はソースコードの修正が必要です。

## 同期ルール

### Notion → Google Calendar
- **時間指定あり** または **複数日にまたがる** タスクのみ同期
- 単一日・時間なしのタスクは同期対象外
- 担当者がいないタスクは同期対象外
- 時間指定イベントには Google Meet リンクが自動付与

### Google Calendar → Notion
- カレンダーで不参加（decline）→ Notion の担当者から除外（タスクは削除しない）
- 主催者がイベント削除 → Notion タスクをアーカイブ
- 参加者がイベント削除 → 担当者から除外のみ
- イベントのタイトル・日時・担当者の変更は Notion に反映

## 動作確認

```bash
# ヘルスチェック
curl https://notionwebhook-xxx.run.app/

# ステータス確認
curl https://notionwebhook-xxx.run.app/status

# Watch 手動更新
curl -X POST https://renewwatch-xxx.run.app/renew-watch
```

## トラブルシューティング

### syncToken エラー（410 Sync token invalid）

syncToken が無効化された場合、Firestore の `userSyncState` コレクションから該当ユーザーのドキュメントの `syncToken` を `null` に設定してください。次回の同期で自動的にフル同期が実行されます。

### Webhook が届かない

1. Cloud Run のログで受信状況を確認
2. Notion Integration の Webhook URL 設定を確認
3. `renewwatch` を実行して Watch を再設定

### Google Calendar への書き込み権限エラー（403）

外部主催のイベントなど、書き込み権限がない場合は自動的に `googleWritable: false` フラグが設定され、以降の書き戻しがスキップされます。

## 開発

```bash
# 依存関係インストール
npm install

# 開発サーバー起動
npm run dev

# 型チェック
npm run typecheck

# ビルド
npm run build
```

## ライセンス

[MIT License](LICENSE)
