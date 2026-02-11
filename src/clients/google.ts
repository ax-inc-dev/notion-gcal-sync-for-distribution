/**
 * Google API クライアント（Calendar, Admin Directory）
 */

import { google, calendar_v3, admin_directory_v1 } from 'googleapis';
import { JWT } from 'google-auth-library';
import { getSecret } from './secrets';

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  project_id: string;
}

let serviceAccountKey: ServiceAccountKey | null = null;

export async function initializeGoogleAuth(): Promise<void> {
  // 環境変数（Base64 or JSON）またはSecret Managerから取得
  let keyJson = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  
  if (!keyJson) {
    try {
      keyJson = await getSecret('sa-key');
    } catch (error) {
      console.log('⚠️ Secret Managerからsa-key取得失敗');
    }
  }
  
  if (!keyJson) {
    throw new Error('Google Service Account key not found');
  }
  
  try {
    serviceAccountKey = JSON.parse(keyJson);
  } catch {
    // Base64の可能性
    try {
      serviceAccountKey = JSON.parse(Buffer.from(keyJson, 'base64').toString('utf8'));
    } catch {
      throw new Error('Failed to parse Google Service Account key');
    }
  }
}

/**
 * 指定ユーザーとしてカレンダーAPIクライアントを作成（ドメインワイド委任）
 */
export function createCalendarClient(userEmail: string): calendar_v3.Calendar {
  if (!serviceAccountKey) {
    throw new Error('Google Auth not initialized');
  }
  
  const jwtClient = new JWT({
    email: serviceAccountKey.client_email,
    key: serviceAccountKey.private_key,
    scopes: ['https://www.googleapis.com/auth/calendar'],
    subject: userEmail,
  });
  
  return google.calendar({ version: 'v3', auth: jwtClient });
}

/**
 * Admin Directory API クライアント（管理者として実行）
 */
export function createAdminClient(adminEmail: string): admin_directory_v1.Admin {
  if (!serviceAccountKey) {
    throw new Error('Google Auth not initialized');
  }
  
  const jwtClient = new JWT({
    email: serviceAccountKey.client_email,
    key: serviceAccountKey.private_key,
    scopes: ['https://www.googleapis.com/auth/admin.directory.user.readonly'],
    subject: adminEmail,
  });
  
  return google.admin({ version: 'directory_v1', auth: jwtClient });
}

/**
 * Workspace全ユーザーを取得
 */
export async function getAllWorkspaceUsers(
  adminEmail: string,
  domain: string
): Promise<string[]> {
  console.log(`🔍 Workspace全ユーザー取得: ${domain}`);
  
  const admin = createAdminClient(adminEmail);
  
  const response = await admin.users.list({
    domain,
    maxResults: 500,
    orderBy: 'email',
  });
  
  const users = response.data.users || [];
  const validEmails = users
    .filter(u => u.primaryEmail && !u.suspended)
    .map(u => u.primaryEmail!)
    .filter(email => email.endsWith(`@${domain}`));
  
  console.log(`✅ 有効ユーザー: ${validEmails.length}人`);
  return validEmails;
}

