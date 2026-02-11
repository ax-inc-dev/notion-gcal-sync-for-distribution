/**
 * Google Calendar Push 通知ハンドラー
 * 
 * Google Calendar → Notion 同期
 * - decline時は担当から外すだけ（0人でも残す）
 * - organizerによる削除時のみNotionをアーカイブ
 */

import { Request, Response } from 'express';
import { createCalendarClient } from '../clients/google';
import { getNotionClient, getNotionUserIdByEmail, refreshNotionUserMap } from '../clients/notion';
import {
  getPageMappingByICalUID,
  getPageMappingByEventId,
  getPageMappingByNotionId,
  getPageMappingByInstanceKey,
  createPageMapping,
  updateSyncFlags,
  isRecentlyWrittenBy,
} from '../repositories/pageMappingRepository';
import {
  getUserSyncState,
  updateUserSyncToken,
  clearUserSyncToken,
} from '../repositories/userSyncStateRepository';
import {
  getUserEmailFromChannelId,
  getWatchChannel,
} from '../repositories/watchChannelRepository';
import { PageMapping } from '../models/types';
import { calendar_v3 } from 'googleapis';

// 設定（すべて環境変数で指定が必須）
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is required`);
  }
  return value;
}

const NOTION_DB_ID = requireEnv('NOTION_DB_ID');
const WORKSPACE_DOMAIN = requireEnv('WORKSPACE_DOMAIN');
const SYSTEM_START_TIME = process.env.SYSTEM_START_TIME || new Date().toISOString();

/**
 * Google Push 通知メインハンドラー
 */
export async function handleGooglePush(req: Request, res: Response): Promise<void> {
  const channelId = req.headers['x-goog-channel-id'] as string;
  const resourceState = req.headers['x-goog-resource-state'] as string;
  const resourceId = req.headers['x-goog-resource-id'] as string;
  
  console.log(`📅 Google Push: channelId=${channelId}, state=${resourceState}`);
  
  // sync確認（初回通知）はすぐに返す
  if (resourceState === 'sync') {
    console.log('✅ sync確認完了');
    res.status(200).json({ success: true, message: 'sync acknowledged' });
    return;
  }
  
  // channelIdからユーザーを復元
  const userEmail = await getUserEmailFromChannelId(channelId);
  
  if (!userEmail) {
    console.log(`⚠️ channelIdからユーザーを復元できません: ${channelId}`);
    res.status(200).json({ success: true, message: 'Unknown channel' });
    return;
  }
  
  console.log(`👤 対象ユーザー: ${userEmail}`);
  
  try {
    // 増分同期を実行
    await processUserCalendarChanges(userEmail);
    
    res.status(200).json({ success: true, message: 'Processed' });
    
  } catch (error) {
    console.error('❌ Push処理エラー:', error);
    res.status(200).json({ 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    });
  }
}

/**
 * ユーザーのカレンダー変更を処理（syncToken使用）
 */
async function processUserCalendarChanges(userEmail: string): Promise<void> {
  console.log(`🔄 増分同期開始: ${userEmail}`);
  
  const calendar = createCalendarClient(userEmail);
  
  // syncTokenを取得
  const syncState = await getUserSyncState(userEmail);
  let syncToken = syncState?.syncToken || null;
  
  let pageToken: string | undefined;
  let events: calendar_v3.Schema$Event[] = [];
  let newSyncToken: string | undefined;
  
  try {
    do {
      const params: calendar_v3.Params$Resource$Events$List = {
        calendarId: 'primary',
        maxResults: 100,
        singleEvents: true,
      };
      
      if (syncToken && !pageToken) {
        params.syncToken = syncToken;
      } else if (pageToken) {
        params.pageToken = pageToken;
      } else {
        // 初回: 過去7日〜未来30日
        const now = new Date();
        params.timeMin = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
        params.timeMax = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      }
      
      const response = await calendar.events.list(params);
      
      if (response.data.items) {
        events.push(...response.data.items);
      }
      
      pageToken = response.data.nextPageToken || undefined;
      newSyncToken = response.data.nextSyncToken || undefined;
      
    } while (pageToken);
    
  } catch (error: any) {
    // syncToken無効の場合はクリアして再試行
    if (error.code === 410 || error.message?.includes('Sync token')) {
      console.log('⚠️ syncToken無効、フル同期に切り替え');
      await clearUserSyncToken(userEmail);
      // 再帰呼び出し（syncTokenなしで）
      await processUserCalendarChanges(userEmail);
      return;
    }
    throw error;
  }
  
  console.log(`📋 変更イベント数: ${events.length}`);
  
  // 各イベントを処理
  for (const event of events) {
    await processEvent(event, userEmail);
  }
  
  // 新しいsyncTokenを保存
  if (newSyncToken) {
    await updateUserSyncToken(userEmail, newSyncToken);
    console.log('✅ syncToken更新完了');
  }
}

/**
 * 個別イベントの処理
 */
async function processEvent(event: calendar_v3.Schema$Event, userEmail: string): Promise<void> {
  const eventId = event.id;
  const eventSummary = event.summary || 'Unknown';
  const iCalUID = event.iCalUID;
  const status = event.status;
  
  console.log(`\n🔍 イベント処理: ${eventSummary} (${eventId})`);
  console.log(`   status=${status}, iCalUID=${iCalUID}`);
  
  // 導入前イベントはスキップ
  if (event.created && new Date(event.created) < new Date(SYSTEM_START_TIME)) {
    console.log('⏭️ 導入前イベントのためスキップ');
    return;
  }
  
  // Notion発のイベント（最近のもの）はループ防止でスキップ
  const syncSource = event.extendedProperties?.shared?.syncSource;
  if (syncSource === 'notion' && event.updated) {
    const updatedTime = new Date(event.updated);
    const timeDiff = (Date.now() - updatedTime.getTime()) / 1000;
    if (timeDiff < 120) {
      console.log(`⏭️ 最近のNotion同期をスキップ (${Math.round(timeDiff)}秒前)`);
      return;
    }
  }
  
  // マッピングを検索
  let mapping = await findMapping(event, userEmail);
  
  // キャンセル（削除）されたイベント
  if (status === 'cancelled') {
    await handleCancelledEvent(event, userEmail, mapping);
    return;
  }
  
  // マッピングがない場合は新規作成
  if (!mapping) {
    await createNotionTaskFromEvent(event, userEmail);
    return;
  }
  
  // Firestoreでループ防止チェック（Notion側が最近書き込んだ場合はスキップ）
  if (isRecentlyWrittenBy(mapping, 'notion', 120)) {
    console.log('⏭️ 最近のNotion書き込みのためスキップ（Firestoreループ防止）');
    return;
  }
  
  // 参加者の不参加チェック
  const attendees = event.attendees || [];
  const declinedUsers = attendees.filter(
    a => a.responseStatus === 'declined' && 
         a.email && 
         a.email.endsWith(`@${WORKSPACE_DOMAIN}`)
  );
  
  if (declinedUsers.length > 0) {
    console.log(`👋 不参加者検出: ${declinedUsers.map(a => a.email).join(', ')}`);
    for (const declined of declinedUsers) {
      await removeAssigneeFromNotion(mapping, declined.email!);
    }
  }
  
  // マッピング済みイベントの更新（Name/日付/meet_URL/担当をNotionへ反映）
  await updateNotionFromGoogleEvent(event, mapping);
}

/**
 * 繰り返しイベントかどうかを判定
 */
function isRecurringInstance(event: calendar_v3.Schema$Event): boolean {
  return !!(event.recurringEventId || event.originalStartTime);
}

/**
 * イベントのインスタンスキーを計算（繰り返しイベント用）
 * instanceKey = "{iCalUID}:{startDate}"
 */
function computeInstanceKey(event: calendar_v3.Schema$Event): string | null {
  if (!event.iCalUID) return null;
  
  // originalStartTimeを優先、なければstartを使用
  let startStr: string | null = null;
  if (event.originalStartTime?.dateTime) {
    startStr = event.originalStartTime.dateTime;
  } else if (event.originalStartTime?.date) {
    startStr = event.originalStartTime.date;
  } else if (event.start?.dateTime) {
    startStr = event.start.dateTime;
  } else if (event.start?.date) {
    startStr = event.start.date;
  }
  
  if (!startStr) return null;
  
  // 日時部分のみ使用（タイムゾーン差異を吸収するためUTCに正規化）
  const date = new Date(startStr);
  const normalizedStart = date.toISOString().split('T')[0]; // YYYY-MM-DD形式
  
  return `${event.iCalUID}:${normalizedStart}`;
}

/**
 * マッピングを検索
 */
async function findMapping(
  event: calendar_v3.Schema$Event,
  userEmail: string
): Promise<PageMapping | null> {
  // 1. extendedPropertiesからnotionPageIdを取得
  const notionPageId = event.extendedProperties?.shared?.notionPageId;
  if (notionPageId) {
    const mapping = await getPageMappingByNotionId(notionPageId);
    if (mapping) {
      console.log(`📌 extendedPropertiesからマッピング発見: ${notionPageId}`);
      return mapping;
    }
  }
  
  // 2. 繰り返しインスタンスの場合: instanceKeyで検索（iCalUIDは使わない）
  if (isRecurringInstance(event)) {
    const instanceKey = computeInstanceKey(event);
    if (instanceKey) {
      const mapping = await getPageMappingByInstanceKey(instanceKey);
      if (mapping) {
        console.log(`📌 instanceKeyからマッピング発見: ${instanceKey}`);
        return mapping;
      }
      console.log(`🔄 繰り返しインスタンス、instanceKeyなし: ${instanceKey}`);
    }
    // 繰り返しの場合はiCalUIDでの検索はスキップ（別インスタンスへの誤紐付け防止）
  } else {
    // 通常イベント: iCalUIDで検索
    if (event.iCalUID) {
      const mapping = await getPageMappingByICalUID(event.iCalUID);
      if (mapping) {
        console.log(`📌 iCalUIDからマッピング発見: ${event.iCalUID}`);
        return mapping;
      }
    }
  }
  
  // 3. eventIdで検索
  if (event.id) {
    const mapping = await getPageMappingByEventId(event.id);
    if (mapping) {
      console.log(`📌 eventIdからマッピング発見: ${event.id}`);
      return mapping;
    }
  }
  
  // 4. descriptionからページIDを抽出
  if (event.description) {
    const match = event.description.match(/ページID: ([a-f0-9-]+)/);
    if (match) {
      const pageId = match[1];
      const mapping = await getPageMappingByNotionId(pageId);
      if (mapping) {
        console.log(`📌 descriptionからマッピング発見: ${pageId}`);
        return mapping;
      }
    }
  }
  
  console.log('⚠️ マッピングが見つかりません');
  return null;
}

/**
 * キャンセルされたイベントの処理
 */
async function handleCancelledEvent(
  event: calendar_v3.Schema$Event,
  userEmail: string,
  mapping: PageMapping | null
): Promise<void> {
  console.log(`🗑️ キャンセルイベント処理: ${event.summary}`);
  
  if (!mapping) {
    console.log('⚠️ マッピングなし、処理スキップ');
    return;
  }
  
  // organizerがキャンセルした場合のみNotionをアーカイブ
  const isOrganizer = event.organizer?.email === userEmail;
  
  if (isOrganizer) {
    console.log('👤 主催者によるキャンセル → Notionタスクをアーカイブ');
    await archiveNotionTask(mapping.notionPageId);
  } else {
    console.log('👋 参加者のキャンセル → 担当から除外のみ');
    await removeAssigneeFromNotion(mapping, userEmail);
  }
}

/**
 * Notionタスクから担当者を除外（0人でも残す）
 */
async function removeAssigneeFromNotion(mapping: PageMapping | null, userEmail: string): Promise<void> {
  if (!mapping) {
    console.log('⚠️ マッピングなし、担当者除外をスキップ');
    return;
  }
  
  console.log(`👋 担当者除外: ${userEmail} from ${mapping.notionPageId}`);
  
  try {
    const notion = getNotionClient();
    
    // 現在のページを取得
    const page = await notion.pages.retrieve({ page_id: mapping.notionPageId });
    
    if ('archived' in page && page.archived) {
      console.log('⏭️ ページは既にアーカイブ済み');
      return;
    }
    
    // 担当者リストを取得
    if (!('properties' in page)) {
      return;
    }
    
    const props = page.properties;
    if (!('担当' in props) || props['担当'].type !== 'people') {
      console.log('⚠️ 担当プロパティが見つかりません');
      return;
    }
    
    const currentAssignees = props['担当'].people;
    
    // 該当ユーザーのNotion IDを取得
    const userNotionId = await getNotionUserIdByEmail(userEmail);
    
    if (!userNotionId) {
      console.log(`⚠️ Notion上でユーザーが見つかりません: ${userEmail}`);
      return;
    }
    
    // 該当ユーザーを除外した新リスト
    const newAssignees = currentAssignees
      .filter(a => a.id !== userNotionId)
      .map(a => ({ id: a.id }));
    
    console.log(`📝 担当者更新: ${currentAssignees.length}人 → ${newAssignees.length}人`);
    
    // ★重要: 0人でもアーカイブしない（ユーザー要件）
    // 担当者が0人になっても、タスクは残す
    await notion.pages.update({
      page_id: mapping.notionPageId,
      properties: {
        '担当': { people: newAssignees },
      },
    });
    
    console.log('✅ 担当者除外完了');
    
  } catch (error) {
    console.error('❌ 担当者除外エラー:', error);
  }
}

/**
 * Notionタスクをアーカイブ
 */
async function archiveNotionTask(notionPageId: string): Promise<void> {
  console.log(`🗑️ Notionタスクアーカイブ: ${notionPageId}`);
  
  try {
    const notion = getNotionClient();
    
    await notion.pages.update({
      page_id: notionPageId,
      archived: true,
    });
    
    console.log('✅ アーカイブ完了');
    
  } catch (error) {
    console.error('❌ アーカイブエラー:', error);
  }
}

/**
 * Google CalendarイベントからNotionタスクを新規作成
 * 繰り返しイベントの場合は各インスタンスごとにタスクを作成
 */
async function createNotionTaskFromEvent(
  event: calendar_v3.Schema$Event,
  userEmail: string
): Promise<void> {
  console.log(`📝 Notionタスク新規作成: ${event.summary}`);
  
  // 繰り返しインスタンスかどうかを判定
  const isRecurring = isRecurringInstance(event);
  const instanceKey = isRecurring ? computeInstanceKey(event) : null;
  
  if (isRecurring) {
    console.log(`🔄 繰り返しインスタンス: instanceKey=${instanceKey}`);
  }
  
  try {
    // 作成対象か判定
    const eventOrganizerEmail = event.organizer?.email || '';
    const isExternalOrganizer = !eventOrganizerEmail.endsWith(`@${WORKSPACE_DOMAIN}`);
    
    // 主催者を決定（外部主催の場合は処理を行ったユーザー）
    const organizerEmail = isExternalOrganizer ? userEmail : eventOrganizerEmail;
    
    if (isExternalOrganizer) {
      console.log(`📩 外部主催イベント: organizer=${eventOrganizerEmail}, 処理ユーザー=${userEmail}`);
    }
    
    // タイトルがない場合はスキップ
    if (!event.summary || event.summary.trim() === '') {
      console.log('⏭️ タイトルがないためスキップ');
      return;
    }
    
    // 日付の変換
    const dateProperty = convertEventDateToNotionDate(event);
    if (!dateProperty) {
      console.log('⏭️ 日付が取得できないためスキップ');
      return;
    }
    
    // 参加者をNotion担当者IDに変換
    const attendees = event.attendees || [];
    const acceptedAttendees = attendees.filter(
      a => (a.responseStatus === 'accepted' || a.responseStatus === 'tentative' || a.responseStatus === 'needsAction') &&
           a.email &&
           a.email.endsWith(`@${WORKSPACE_DOMAIN}`)
    );
    
    // 主催者も含める
    const allEmails = new Set<string>();
    if (organizerEmail.endsWith(`@${WORKSPACE_DOMAIN}`)) {
      allEmails.add(organizerEmail);
    }
    acceptedAttendees.forEach(a => {
      if (a.email) allEmails.add(a.email);
    });
    
    // NotionユーザーIDに変換
    const assigneeIds: { id: string }[] = [];
    for (const email of allEmails) {
      const notionUserId = await getNotionUserIdByEmail(email);
      if (notionUserId) {
        assigneeIds.push({ id: notionUserId });
      }
    }
    
    console.log(`👥 担当者: ${assigneeIds.length}人`);
    
    // Meet URLを取得
    const meetUrl = event.hangoutLink || null;
    
    // Notionタスク作成
    const notion = getNotionClient();
    
    const properties: Record<string, any> = {
      'Name': {
        title: [{ text: { content: event.summary } }],
      },
      '日付': {
        date: dateProperty,
      },
    };
    
    // 担当者があれば設定
    if (assigneeIds.length > 0) {
      properties['担当'] = { people: assigneeIds };
    }
    
    // Meet URLがあれば設定
    if (meetUrl) {
      properties['meet_URL'] = { url: meetUrl };
    }
    
    const newPage = await notion.pages.create({
      parent: { database_id: NOTION_DB_ID },
      properties,
    });
    
    console.log(`✅ Notionタスク作成完了: ${newPage.id}`);
    
    // Firestoreにマッピング保存（繰り返しの場合はinstanceKeyを含める）
    try {
      await createPageMapping({
        notionPageId: newPage.id,
        organizerEmail: organizerEmail,
        organizerEventId: event.id!,
        organizerICalUID: event.iCalUID!,
        instanceKey: instanceKey || undefined,
        eventOrganizerEmail: eventOrganizerEmail || undefined,
        googleWritable: !isExternalOrganizer, // 外部主催はGoogle書き込み不可の可能性が高い
        lastWriteSource: 'google',
      });
      console.log('✅ マッピング保存完了');
    } catch (mappingError: any) {
      // 競合（二重作成）の場合、作成したNotionページをアーカイブして終了
      if (mappingError.message?.includes('already exists')) {
        console.warn('⚠️ マッピング競合検出、作成したNotionページをアーカイブ');
        try {
          await notion.pages.update({
            page_id: newPage.id,
            archived: true,
          });
          console.log('✅ 重複タスクをアーカイブ完了');
        } catch (archiveError) {
          console.error('❌ 重複タスクアーカイブ失敗:', archiveError);
        }
        return;
      }
      throw mappingError;
    }
    
    // Google側にextendedPropertiesを追加（ループ防止）
    try {
      const calendar = createCalendarClient(organizerEmail);
      await calendar.events.patch({
        calendarId: 'primary',
        eventId: event.id!,
        requestBody: {
          extendedProperties: {
            shared: {
              syncSource: 'google',
              notionPageId: newPage.id,
            },
          },
        },
      });
      console.log('✅ Google側にextendedProperties追加完了');
    } catch (patchError) {
      console.warn('⚠️ extendedProperties追加失敗（続行）:', patchError);
    }
    
  } catch (error) {
    console.error('❌ Notionタスク作成エラー:', error);
  }
}

/**
 * Google CalendarイベントをNotion日付形式に変換
 */
function convertEventDateToNotionDate(event: calendar_v3.Schema$Event): { start: string; end?: string } | null {
  // 全日イベント
  if (event.start?.date) {
    const start = event.start.date;
    const end = event.end?.date;
    
    // 全日イベントの終了日は翌日になるので1日引く
    if (end && end !== start) {
      const endDate = new Date(end);
      endDate.setDate(endDate.getDate() - 1);
      const adjustedEnd = endDate.toISOString().split('T')[0];
      
      // 同じ日なら終了日は不要
      if (adjustedEnd === start) {
        return { start };
      }
      return { start, end: adjustedEnd };
    }
    
    return { start };
  }
  
  // 時間指定イベント
  if (event.start?.dateTime) {
    const start = event.start.dateTime;
    const end = event.end?.dateTime;
    
    if (end) {
      return { start, end };
    }
    return { start };
  }
  
  return null;
}

/**
 * Google CalendarイベントからNotionタスクを更新
 * Name/日付/meet_URL/担当を同期
 */
async function updateNotionFromGoogleEvent(
  event: calendar_v3.Schema$Event,
  mapping: PageMapping
): Promise<void> {
  console.log(`🔄 Notionタスク更新: ${event.summary}`);
  
  try {
    const notion = getNotionClient();
    await refreshNotionUserMap();
    
    // 日付の変換
    const dateProperty = convertEventDateToNotionDate(event);
    
    // 参加者をNotion担当者IDに変換（declined以外）
    const attendees = event.attendees || [];
    const activeAttendees = attendees.filter(
      a => a.responseStatus !== 'declined' &&
           a.email &&
           a.email.endsWith(`@${WORKSPACE_DOMAIN}`)
    );
    
    // 主催者も含める（ワークスペースドメインの場合）
    const organizerEmail = event.organizer?.email;
    const allEmails = new Set<string>();
    if (organizerEmail && organizerEmail.endsWith(`@${WORKSPACE_DOMAIN}`)) {
      allEmails.add(organizerEmail);
    }
    activeAttendees.forEach(a => {
      if (a.email) allEmails.add(a.email);
    });
    
    // NotionユーザーIDに変換
    const assigneeIds: { id: string }[] = [];
    for (const email of allEmails) {
      const notionUserId = await getNotionUserIdByEmail(email);
      if (notionUserId) {
        assigneeIds.push({ id: notionUserId });
      }
    }
    
    // Meet URLを取得
    const meetUrl = event.hangoutLink || null;
    
    // 更新プロパティを構築
    const properties: Record<string, any> = {};
    
    // Name（タイトル）
    if (event.summary) {
      properties['Name'] = {
        title: [{ text: { content: event.summary } }],
      };
    }
    
    // 日付
    if (dateProperty) {
      properties['日付'] = {
        date: dateProperty,
      };
    }
    
    // 担当者
    if (assigneeIds.length > 0) {
      properties['担当'] = { people: assigneeIds };
    }
    
    // Meet URL
    if (meetUrl) {
      properties['meet_URL'] = { url: meetUrl };
    }
    
    // Notionを更新
    await notion.pages.update({
      page_id: mapping.notionPageId,
      properties,
    });
    
    console.log(`✅ Notionタスク更新完了: ${mapping.notionPageId}`);
    
    // Firestoreの同期フラグを更新
    await updateSyncFlags(mapping.notionPageId, 'google');
    
  } catch (error) {
    console.error('❌ Notionタスク更新エラー:', error);
  }
}
