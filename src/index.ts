/**
 * notion-gcal-bridge
 * 
 * Notion ↔ Google Calendar 双方向同期（単一イベント＋attendees方式）
 * 
 * エンドポイント:
 * - POST /             : Notion Webhook (notionwebhook) / Google Push (calendarpush) / Watch更新 (renewwatch)
 * - GET  /             : ヘルスチェック
 * - GET  /status       : 同期ステータス確認
 * - POST /renew-watch  : Watch更新（明示的に呼ぶ場合）
 */

import express, { Request, Response, NextFunction } from 'express';
import { initializeClients } from './clients';
import { handleNotionWebhook } from './handlers/notionWebhook';
import { handleGooglePush } from './handlers/googlePush';
import { handleRenewWatch } from './handlers/renewWatch';
import { getFirestore } from './clients/firestore';

const app = express();
const PORT = process.env.PORT || 8080;

// サービス判定用（環境変数または推論）
const SERVICE_NAME = process.env.K_SERVICE || 'unknown';

app.use(express.json());

// リクエストロギング
app.use((req: Request, _res: Response, next: NextFunction) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} - Service: ${SERVICE_NAME}`);
  next();
});

// ヘルスチェック
app.get('/', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: SERVICE_NAME,
    version: '1.0.0',
    description: 'notion-gcal-bridge: Notion ↔ Google Calendar 双方向同期',
    features: {
      singleEventPerTask: true,
      attendeesInvite: true,
      declineKeepsTask: true,
      firestoreState: true,
    },
  });
});

// ステータス確認
app.get('/status', async (_req: Request, res: Response) => {
  try {
    const db = getFirestore();
    
    // Firestoreの接続確認
    const mappingsSnapshot = await db.collection('pageMappings').limit(1).get();
    const watchSnapshot = await db.collection('watchChannels').limit(1).get();
    
    res.json({
      status: 'ok',
      service: SERVICE_NAME,
      firestore: {
        connected: true,
        pageMappingsCount: mappingsSnapshot.size >= 0 ? 'accessible' : 'error',
        watchChannelsCount: watchSnapshot.size >= 0 ? 'accessible' : 'error',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      service: SERVICE_NAME,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
});

// メインPOSTエンドポイント（サービスごとに分岐）
app.post('/', async (req: Request, res: Response) => {
  try {
    // Google Calendar Push通知の判定（X-Goog-Channel-IDヘッダーがある）
    const channelId = req.headers['x-goog-channel-id'] as string | undefined;
    const resourceState = req.headers['x-goog-resource-state'] as string | undefined;
    
    if (channelId && resourceState) {
      // Google Calendar Push通知
      console.log(`📅 Google Push通知受信: channelId=${channelId}, state=${resourceState}`);
      await handleGooglePush(req, res);
      return;
    }
    
    // Notion Webhookの判定（verification_token or entity/type）
    const body = req.body;
    if (body.verification_token || (body.type && body.entity)) {
      console.log(`📝 Notion Webhook受信: type=${body.type || 'verification'}`);
      await handleNotionWebhook(req, res);
      return;
    }
    
    // renewwatch からの呼び出し（Cloud Scheduler等）
    // K_SERVICE が renewwatch の場合、または明示的なトリガー
    if (SERVICE_NAME.includes('renewwatch') || body.trigger === 'renew-watch') {
      console.log('🔄 Watch更新トリガー');
      await handleRenewWatch(req, res);
      return;
    }
    
    // 判別できない場合
    console.log('⚠️ 不明なリクエスト:', JSON.stringify(body).substring(0, 200));
    res.status(200).json({ 
      success: true, 
      message: 'Request received but no handler matched',
      service: SERVICE_NAME,
    });
    
  } catch (error) {
    console.error('❌ POSTハンドラエラー:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// 明示的なWatch更新エンドポイント
app.post('/renew-watch', async (req: Request, res: Response) => {
  try {
    console.log('🔄 /renew-watch 明示的呼び出し');
    await handleRenewWatch(req, res);
  } catch (error) {
    console.error('❌ Watch更新エラー:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// 起動
async function main() {
  try {
    console.log('🚀 v2同期サーバー起動中...');
    
    // クライアント初期化
    await initializeClients();
    
    app.listen(PORT, () => {
      console.log(`✅ サーバー起動完了: ポート ${PORT}`);
      console.log(`📋 サービス名: ${SERVICE_NAME}`);
      console.log('🔧 v2機能:');
      console.log('   - 単一イベント方式（複数担当でも1イベント）');
      console.log('   - attendees招待（Meetは1つ）');
      console.log('   - decline時は担当から外すだけ（0人でも残す）');
      console.log('   - Firestore永続化');
    });
  } catch (error) {
    console.error('❌ 起動エラー:', error);
    process.exit(1);
  }
}

main();

