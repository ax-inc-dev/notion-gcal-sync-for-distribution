/**
 * Notion API クライアント
 */

import { Client } from '@notionhq/client';
import { getSecret } from './secrets';

let notionClient: Client | null = null;

export async function initializeNotionClient(): Promise<Client> {
  if (!notionClient) {
    // Secret Managerからトークンを取得、なければ環境変数
    let token = process.env.NOTION_API_KEY || process.env.NOTION_TOKEN;
    
    try {
      const secretToken = await getSecret('notion-token');
      if (secretToken) {
        token = secretToken;
      }
    } catch (error) {
      console.log('⚠️ Secret Managerからnotion-token取得失敗、環境変数を使用');
    }
    
    if (!token) {
      throw new Error('Notion API token not found');
    }
    
    notionClient = new Client({ auth: token });
  }
  return notionClient;
}

export function getNotionClient(): Client {
  if (!notionClient) {
    throw new Error('Notion client not initialized. Call initializeNotionClient() first.');
  }
  return notionClient;
}

/**
 * Notionのメール→ユーザーIDマッピングをキャッシュ
 */
let notionUserMap: Map<string, string> = new Map();
let notionUserMapLastFetched = 0;
const CACHE_TTL = 10 * 60 * 1000; // 10分

export async function refreshNotionUserMap(): Promise<Map<string, string>> {
  const now = Date.now();
  if (now - notionUserMapLastFetched < CACHE_TTL && notionUserMap.size > 0) {
    return notionUserMap;
  }
  
  console.log('🔄 Notionユーザーリスト更新中...');
  const client = getNotionClient();
  
  const users: Array<{ id: string; email?: string }> = [];
  let cursor: string | undefined;
  
  do {
    const response = await client.users.list({ start_cursor: cursor });
    for (const user of response.results) {
      if (user.type === 'person' && 'person' in user && user.person?.email) {
        users.push({ id: user.id, email: user.person.email });
      }
    }
    cursor = response.has_more ? response.next_cursor ?? undefined : undefined;
  } while (cursor);
  
  notionUserMap = new Map(
    users.map(u => [u.email!.toLowerCase(), u.id])
  );
  notionUserMapLastFetched = now;
  
  console.log(`✅ Notionユーザー ${notionUserMap.size}人をキャッシュ`);
  return notionUserMap;
}

export async function getNotionUserIdByEmail(email: string): Promise<string | undefined> {
  const map = await refreshNotionUserMap();
  return map.get(email.toLowerCase());
}

