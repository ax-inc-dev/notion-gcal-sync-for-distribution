/**
 * 全クライアントの初期化
 */

import { initializeFirestore } from './firestore';
import { initializeNotionClient } from './notion';
import { initializeGoogleAuth } from './google';

export async function initializeClients(): Promise<void> {
  console.log('🔧 クライアント初期化開始...');
  
  // Firestore
  initializeFirestore();
  console.log('  ✅ Firestore');
  
  // Notion
  await initializeNotionClient();
  console.log('  ✅ Notion');
  
  // Google Auth（サービスアカウント）
  await initializeGoogleAuth();
  console.log('  ✅ Google Auth');
  
  console.log('🔧 クライアント初期化完了');
}

