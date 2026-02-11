/**
 * Watch更新ハンドラー
 * 
 * 全ユーザーのGoogle Calendar events.watch を設定/更新
 */

import { Request, Response } from 'express';
import { createCalendarClient, getAllWorkspaceUsers } from '../clients/google';
import {
  upsertWatchChannel,
  getWatchChannelByUser,
  deleteWatchChannel,
  getAllWatchChannels,
} from '../repositories/watchChannelRepository';

// 設定（すべて環境変数で指定が必須）
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is required`);
  }
  return value;
}

const ADMIN_EMAIL = requireEnv('ADMIN_EMAIL');
const WORKSPACE_DOMAIN = requireEnv('WORKSPACE_DOMAIN');
const PUSH_ENDPOINT = process.env.CAL_PUSH_URL || process.env.CALENDARPUSH_URL || '';
const WATCH_TTL_SECONDS = 7 * 24 * 60 * 60; // 7日

/**
 * Watch更新メインハンドラー
 */
export async function handleRenewWatch(req: Request, res: Response): Promise<void> {
  console.log('🔄 Watch更新開始');
  
  if (!PUSH_ENDPOINT) {
    console.error('❌ CAL_PUSH_URL が設定されていません');
    res.status(500).json({ 
      success: false, 
      error: 'CAL_PUSH_URL environment variable not set' 
    });
    return;
  }
  
  console.log(`🎯 Push送信先: ${PUSH_ENDPOINT}`);
  
  try {
    // 全Workspaceユーザーを取得
    const users = await getAllWorkspaceUsers(ADMIN_EMAIL, WORKSPACE_DOMAIN);
    console.log(`👥 対象ユーザー: ${users.length}人`);
    
    const results: Array<{
      email: string;
      status: 'success' | 'error' | 'skipped';
      channelId?: string;
      expiration?: string;
      error?: string;
    }> = [];
    
    let successCount = 0;
    let errorCount = 0;
    let skippedCount = 0;
    
    for (const userEmail of users) {
      try {
        // 既存のWatchを確認
        const existingWatch = await getWatchChannelByUser(userEmail);
        
        // 期限が24時間以上残っている場合はスキップ
        if (existingWatch) {
          const remainingMs = existingWatch.expiration.getTime() - Date.now();
          const remainingHours = remainingMs / (1000 * 60 * 60);
          
          if (remainingHours > 24) {
            console.log(`⏭️ ${userEmail}: 期限まで${Math.round(remainingHours)}時間、スキップ`);
            results.push({
              email: userEmail,
              status: 'skipped',
              channelId: existingWatch.channelId,
              expiration: existingWatch.expiration.toISOString(),
            });
            skippedCount++;
            continue;
          }
        }
        
        // 新しいWatch設定
        const result = await setupWatch(userEmail);
        
        results.push({
          email: userEmail,
          status: 'success',
          channelId: result.channelId,
          expiration: result.expiration,
        });
        successCount++;
        
      } catch (error) {
        console.error(`❌ ${userEmail}: Watch設定エラー`, error);
        results.push({
          email: userEmail,
          status: 'error',
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        errorCount++;
      }
    }
    
    console.log(`\n🎉 Watch更新完了`);
    console.log(`   成功: ${successCount}, エラー: ${errorCount}, スキップ: ${skippedCount}`);
    
    res.status(200).json({
      success: true,
      message: 'Watch renewal completed',
      summary: {
        totalUsers: users.length,
        success: successCount,
        error: errorCount,
        skipped: skippedCount,
      },
      pushEndpoint: PUSH_ENDPOINT,
      results,
    });
    
  } catch (error) {
    console.error('❌ Watch更新エラー:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

/**
 * ユーザーのWatch設定
 */
async function setupWatch(userEmail: string): Promise<{ channelId: string; expiration: string }> {
  console.log(`⚙️ Watch設定: ${userEmail}`);
  
  const calendar = createCalendarClient(userEmail);
  
  // channelId: base64url(email) で可逆に
  const channelId = Buffer.from(userEmail).toString('base64url');
  
  // 期限
  const expiration = Date.now() + WATCH_TTL_SECONDS * 1000;
  
  const response = await calendar.events.watch({
    calendarId: 'primary',
    requestBody: {
      id: channelId,
      type: 'web_hook',
      address: PUSH_ENDPOINT,
      params: {
        ttl: String(WATCH_TTL_SECONDS),
      },
    },
  });
  
  const resourceId = response.data.resourceId;
  const actualExpiration = response.data.expiration;
  
  console.log(`✅ ${userEmail}: Watch設定完了`);
  console.log(`   channelId: ${channelId}`);
  console.log(`   resourceId: ${resourceId}`);
  console.log(`   expiration: ${actualExpiration}`);
  
  // Firestoreに保存
  await upsertWatchChannel({
    channelId,
    userEmail,
    resourceId: resourceId || '',
    expiration: new Date(Number(actualExpiration)),
  });
  
  return {
    channelId,
    expiration: new Date(Number(actualExpiration)).toISOString(),
  };
}

/**
 * Watch停止（必要に応じて）
 */
export async function stopWatch(channelId: string, resourceId: string, userEmail: string): Promise<void> {
  console.log(`🛑 Watch停止: ${userEmail}`);
  
  try {
    const calendar = createCalendarClient(userEmail);
    
    await calendar.channels.stop({
      requestBody: {
        id: channelId,
        resourceId,
      },
    });
    
    await deleteWatchChannel(channelId);
    console.log('✅ Watch停止完了');
    
  } catch (error) {
    console.error('❌ Watch停止エラー:', error);
  }
}

