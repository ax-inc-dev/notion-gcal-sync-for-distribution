/**
 * Notion Webhook ハンドラー
 * 
 * Notion → Google Calendar 同期（単一イベント＋attendees方式）
 */

import { Request, Response } from 'express';
import { getNotionClient, getNotionUserIdByEmail, refreshNotionUserMap } from '../clients/notion';
import { createCalendarClient, getAllWorkspaceUsers } from '../clients/google';
import {
  getPageMappingByNotionId,
  createPageMapping,
  deletePageMapping,
  pageMappingExists,
  updateSyncFlags,
  setGoogleWritable,
  isRecentlyWrittenBy,
} from '../repositories/pageMappingRepository';
import { NotionPageDetails, PageMapping } from '../models/types';
import { PageObjectResponse } from '@notionhq/client/build/src/api-endpoints';

// 設定（すべて環境変数で指定が必須）
const NOTION_DB_ID = requireEnv('NOTION_DB_ID');
const VERIFICATION_TOKEN = requireEnv('NOTION_VERIFICATION_TOKEN');
const ADMIN_EMAIL = requireEnv('ADMIN_EMAIL');
const WORKSPACE_DOMAIN = requireEnv('WORKSPACE_DOMAIN');
const SYSTEM_START_TIME = process.env.SYSTEM_START_TIME || new Date().toISOString();

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is required`);
  }
  return value;
}

/**
 * Notion Webhook メインハンドラー
 */
export async function handleNotionWebhook(req: Request, res: Response): Promise<void> {
  const body = req.body;
  
  console.log('📝 Notion Webhook受信:', JSON.stringify(body).substring(0, 500));
  
  // Verification token チェック
  if (body.verification_token) {
    if (body.verification_token === VERIFICATION_TOKEN) {
      console.log('✅ Verification成功');
      res.status(200).json({ success: true });
    } else {
      console.log('❌ Verification失敗');
      res.status(401).json({ error: 'Invalid verification token' });
    }
    return;
  }
  
  // Webhookイベント処理
  if (!body.type || !body.entity) {
    console.log('⚠️ 不明なWebhook形式');
    res.status(200).json({ success: true, message: 'Unknown webhook format' });
    return;
  }
  
  const eventType = body.type as string;
  const entityType = body.entity?.type as string;
  const entityId = body.entity?.id as string;
  
  console.log(`🎯 イベント: ${eventType}, エンティティ: ${entityType}, ID: ${entityId}`);
  
  if (entityType !== 'page') {
    console.log('⏭️ ページ以外のイベントはスキップ');
    res.status(200).json({ success: true, message: 'Non-page event skipped' });
    return;
  }
  
  try {
    switch (eventType) {
      case 'page.created':
      case 'page.properties_updated':
        await handlePageCreateOrUpdate(entityId, eventType);
        break;
        
      case 'page.deleted':
        await handlePageDeleted(entityId);
        break;
        
      default:
        console.log(`⏭️ 未対応のイベントタイプ: ${eventType}`);
    }
    
    res.status(200).json({ success: true, message: `Processed ${eventType}` });
    
  } catch (error) {
    console.error('❌ Webhook処理エラー:', error);
    res.status(500).json({ 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    });
  }
}

/**
 * ページ作成/更新の処理
 */
async function handlePageCreateOrUpdate(pageId: string, eventType: string): Promise<void> {
  console.log(`🔄 ページ処理開始: ${pageId} (${eventType})`);
  
  // Notion APIの遅延を考慮して待機
  if (eventType === 'page.properties_updated') {
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  
  // ページ詳細を取得
  const pageDetails = await getNotionPageDetails(pageId);
  
  if (!pageDetails) {
    console.log('⚠️ ページ詳細取得失敗');
    return;
  }
  
  // アーカイブされている場合は削除処理
  if (pageDetails.archived) {
    console.log('🗑️ ページはアーカイブ済み、削除処理へ');
    await handlePageDeleted(pageId);
    return;
  }
  
  // 導入前データはスキップ
  if (new Date(pageDetails.createdTime) < new Date(SYSTEM_START_TIME)) {
    console.log(`⏭️ 導入前タスクのためスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 日付がない場合はスキップ
  if (!pageDetails.date?.start) {
    console.log(`⏭️ 日付未設定のためスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 同期対象か判定: 時間指定あり または 複数日にまたがる場合のみ
  const hasTime = pageDetails.date.start.includes('T');
  const isMultiDay = pageDetails.date.end !== null && 
                     pageDetails.date.start.split('T')[0] !== pageDetails.date.end.split('T')[0];
  
  if (!hasTime && !isMultiDay) {
    console.log(`⏭️ 単一日・時間なしタスクはスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 過去タスクはスキップ（既存マッピングがあっても更新しない）
  const taskEndDate = pageDetails.date.end || pageDetails.date.start;
  const taskEnd = new Date(taskEndDate.split('T')[0] + 'T23:59:59');
  if (taskEnd < new Date()) {
    console.log(`⏭️ 過去タスクのためスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 担当者がいない場合はスキップ
  if (pageDetails.assignees.length === 0) {
    console.log(`⏭️ 担当者未設定のためスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 有効な担当者メールを抽出
  const validUsers = await getAllWorkspaceUsers(ADMIN_EMAIL, WORKSPACE_DOMAIN);
  const validAssignees = pageDetails.assignees.filter(
    a => a.email && validUsers.includes(a.email)
  );
  
  if (validAssignees.length === 0) {
    console.log(`⏭️ 有効な担当者がいないためスキップ: ${pageDetails.title}`);
    return;
  }
  
  // 既存マッピングを確認
  const existingMapping = await getPageMappingByNotionId(pageId);
  
  // ループ防止: Google側が最近書き込んだ場合はスキップ
  if (isRecentlyWrittenBy(existingMapping, 'google', 120)) {
    console.log('⏭️ 最近のGoogle書き込みのためスキップ（Firestoreループ防止）');
    return;
  }
  
  // Googleへの書き込み不可フラグがある場合はスキップ
  if (existingMapping && existingMapping.googleWritable === false) {
    console.log('⏭️ Googleへの書き込み不可のためスキップ（外部イベント等）');
    return;
  }
  
  if (existingMapping) {
    // 更新処理
    await updateGoogleEvent(pageDetails, existingMapping, validAssignees);
  } else {
    // 新規作成
    await createGoogleEvent(pageDetails, validAssignees);
  }
}

/**
 * ページ削除の処理
 */
async function handlePageDeleted(pageId: string): Promise<void> {
  console.log(`🗑️ ページ削除処理: ${pageId}`);
  
  const mapping = await getPageMappingByNotionId(pageId);
  
  if (!mapping) {
    console.log('⚠️ マッピングが見つかりません（既に削除済み？）');
    return;
  }
  
  try {
    // Googleイベントを削除
    const calendar = createCalendarClient(mapping.organizerEmail);
    await calendar.events.delete({
      calendarId: 'primary',
      eventId: mapping.organizerEventId,
    });
    console.log(`✅ Googleイベント削除完了: ${mapping.organizerEventId}`);
  } catch (error: any) {
    if (error.code === 404 || error.message?.includes('notFound')) {
      console.log('⚠️ Googleイベントは既に削除済み');
    } else {
      console.error('❌ Googleイベント削除エラー:', error.message);
    }
  }
  
  // マッピングを削除
  await deletePageMapping(pageId);
  console.log(`✅ マッピング削除完了: ${pageId}`);
}

/**
 * Googleイベント新規作成（単一イベント＋attendees）
 */
async function createGoogleEvent(
  pageDetails: NotionPageDetails,
  validAssignees: Array<{ id: string; name: string; email: string | null }>
): Promise<void> {
  console.log(`📝 Googleイベント作成: ${pageDetails.title}`);
  
  // 主催者は担当先頭
  const organizerEmail = validAssignees[0].email!;
  console.log(`👤 主催者: ${organizerEmail}`);
  
  // attendeesを構築（全担当者）- 全員「参加」ステータスで登録
  const attendees = validAssignees
    .filter(a => a.email)
    .map(a => ({ email: a.email!, responseStatus: 'accepted' }));
  
  console.log(`👥 参加者: ${attendees.map(a => a.email).join(', ')}（全員参加ステータス）`);
  
  // 日時の処理
  const { start, end, isAllDay } = parseNotionDate(pageDetails.date!);
  
  // イベントデータ構築
  const eventResource: any = {
    summary: pageDetails.title,
    description: `Notionから自動作成されたイベント\n\nページID: ${pageDetails.id}`,
    attendees,
    extendedProperties: {
      shared: {
        notionPageId: pageDetails.id,
        syncSource: 'notion',
      },
    },
  };
  
  if (isAllDay) {
    eventResource.start = { date: start };
    eventResource.end = { date: end };
  } else {
    eventResource.start = { dateTime: start };
    eventResource.end = { dateTime: end };
    // 時間指定イベントはGoogle Meet付き
    eventResource.conferenceData = {
      createRequest: {
        requestId: `${pageDetails.id}-${Date.now()}`,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    };
  }
  
  // 主催者のカレンダーにイベント作成
  const calendar = createCalendarClient(organizerEmail);
  
  const response = await calendar.events.insert({
    calendarId: 'primary',
    requestBody: eventResource,
    conferenceDataVersion: 1,
    sendUpdates: 'all', // 参加者に招待を送信
  });
  
  const createdEvent = response.data;
  console.log(`✅ イベント作成完了: ${createdEvent.id}`);
  console.log(`🔗 iCalUID: ${createdEvent.iCalUID}`);
  
  // Meet URLを取得してNotionに書き戻し
  let meetUrl: string | null = null;
  if (createdEvent.conferenceData?.entryPoints) {
    const meetLink = createdEvent.conferenceData.entryPoints.find(
      entryPoint => entryPoint.entryPointType === 'video'
    );
    if (meetLink?.uri) {
      meetUrl = meetLink.uri;
      console.log(`🎥 Meet URL: ${meetUrl}`);
    }
  }
  
  // Firestoreにマッピング保存（同期フラグも設定）
  await createPageMapping({
    notionPageId: pageDetails.id,
    organizerEmail,
    organizerEventId: createdEvent.id!,
    organizerICalUID: createdEvent.iCalUID!,
    lastWriteSource: 'notion',
    googleWritable: true,
  });
  console.log('✅ マッピング保存完了');
  
  // NotionにGoogleEventIDsを書き戻し（互換性のため）
  await updateNotionGoogleEventIds(pageDetails.id, `${organizerEmail}:${createdEvent.id}`);
  
  // NotionにMeet URLを書き戻し
  if (meetUrl) {
    await updateNotionMeetUrl(pageDetails.id, meetUrl);
  }
}

/**
 * Googleイベント更新（attendees更新、Meet再生成防止）
 */
async function updateGoogleEvent(
  pageDetails: NotionPageDetails,
  mapping: PageMapping,
  validAssignees: Array<{ id: string; name: string; email: string | null }>
): Promise<void> {
  console.log(`🔄 Googleイベント更新: ${pageDetails.title}`);
  
  const calendar = createCalendarClient(mapping.organizerEmail);
  
  // 既存イベントを取得
  let existingEvent;
  try {
    const response = await calendar.events.get({
      calendarId: 'primary',
      eventId: mapping.organizerEventId,
    });
    existingEvent = response.data;
  } catch (error: any) {
    if (error.code === 404) {
      console.log('⚠️ Googleイベントが見つかりません、再作成します');
      await deletePageMapping(pageDetails.id);
      await createGoogleEvent(pageDetails, validAssignees);
      return;
    }
    throw error;
  }
  
  // attendeesを構築（全担当者）- 既存の参加者のresponseStatusを保持
  const existingAttendees = existingEvent.attendees || [];
  
  // Notion担当者からattendeesを構築
  // 社内参加者: 既存statusを保持、新規追加はaccepted（needsActionにしない）
  const notionAttendees = validAssignees
    .filter(a => a.email)
    .map(a => {
      // 既存の参加者からresponseStatusを取得
      const existing = existingAttendees.find(e => e.email === a.email);
      return {
        email: a.email!,
        // 既存statusがあれば保持（declined含む）、新規追加はaccepted
        responseStatus: existing?.responseStatus || 'accepted',
      };
    });
  
  // Notion担当者のメールリスト
  const notionEmails = new Set(notionAttendees.map(a => a.email));
  
  // Notionユーザーマップを取得（email → notionUserId）
  const notionUserMap = await refreshNotionUserMap();
  
  // 「Notionに含まれない既存参加者」を処理
  const preservedAttendees = existingAttendees
    .filter(a => a.email && !notionEmails.has(a.email))
    .map(a => {
      const email = a.email!;
      const isInternal = email.endsWith(`@${WORKSPACE_DOMAIN}`);
      const hasNotionAccount = notionUserMap.has(email.toLowerCase());
      
      // Notionアカウントありの社内ユーザー → 不参加に変更
      if (isInternal && hasNotionAccount) {
        console.log(`👋 担当者から外れたためdeclinedに変更: ${email}`);
        return {
          email,
          responseStatus: 'declined',
        };
      }
      
      // それ以外（外部 or NotionアカウントなしGWS）→ 既存statusを保持
      return {
        email,
        responseStatus: a.responseStatus || 'needsAction',
      };
    });
  
  const declinedCount = preservedAttendees.filter(a => a.responseStatus === 'declined').length;
  const preservedCount = preservedAttendees.length - declinedCount;
  
  if (preservedCount > 0) {
    console.log(`👥 既存参加者を保持: ${preservedAttendees.filter(a => a.responseStatus !== 'declined').map(a => a.email).join(', ')}`);
  }
  
  // Notion担当者 + 既存参加者（外部+NotionアカウントなしGWS+declined）を結合
  const attendees = [...notionAttendees, ...preservedAttendees];
  
  // 日時の処理
  const { start, end, isAllDay } = parseNotionDate(pageDetails.date!);
  
  // 更新データ構築（既存のconferenceDataは保持）
  const updateResource: any = {
    summary: pageDetails.title,
    description: `Notionから自動作成されたイベント\n\nページID: ${pageDetails.id}`,
    attendees,
    extendedProperties: existingEvent.extendedProperties,
  };
  
  if (isAllDay) {
    updateResource.start = { date: start };
    updateResource.end = { date: end };
  } else {
    updateResource.start = { dateTime: start };
    updateResource.end = { dateTime: end };
  }
  
  // 既存のconferenceDataを保持（Meet URL再生成防止）
  if (existingEvent.conferenceData) {
    updateResource.conferenceData = existingEvent.conferenceData;
  }
  
  try {
    await calendar.events.update({
      calendarId: 'primary',
      eventId: mapping.organizerEventId,
      requestBody: updateResource,
      sendUpdates: 'all',
    });
    
    console.log(`✅ イベント更新完了: ${mapping.organizerEventId}`);
    
    // Firestoreの同期フラグを更新
    await updateSyncFlags(pageDetails.id, 'notion');
    
    // NotionにGoogleEventIDsを書き戻し（互換性のため）
    await updateNotionGoogleEventIds(pageDetails.id, `${mapping.organizerEmail}:${mapping.organizerEventId}`);
  } catch (error: any) {
    // 403エラー（権限なし）の場合、以降の書き戻しを抑止
    if (error.code === 403 || error.status === 403) {
      console.warn(`⚠️ Googleへの書き込み権限なし、以降の書き戻しを抑止: ${error.message}`);
      await setGoogleWritable(pageDetails.id, false);
      return;
    }
    // その他のエラーは再スロー
    throw error;
  }
}

/**
 * Notionページ詳細を取得
 */
async function getNotionPageDetails(pageId: string): Promise<NotionPageDetails | null> {
  try {
    const notion = getNotionClient();
    const page = await notion.pages.retrieve({ page_id: pageId }) as PageObjectResponse;
    
    const props = page.properties;
    
    // タイトル
    let title = 'Notionタスク';
    if ('Name' in props && props.Name.type === 'title' && props.Name.title.length > 0) {
      title = props.Name.title[0].plain_text;
    }
    
    // 日付
    let date: { start: string | null; end: string | null } | null = null;
    if ('日付' in props && props['日付'].type === 'date' && props['日付'].date) {
      date = {
        start: props['日付'].date.start,
        end: props['日付'].date.end,
      };
    }
    
    // 担当者
    const assignees: Array<{ id: string; name: string; email: string | null }> = [];
    if ('担当' in props && props['担当'].type === 'people') {
      for (const person of props['担当'].people) {
        if ('person' in person && person.person) {
          assignees.push({
            id: person.id,
            name: person.name || 'Unknown',
            email: person.person.email || null,
          });
        }
      }
    }
    
    // GoogleEventIDs（互換性）
    let googleEventIds: string | null = null;
    if ('GoogleEventIDs' in props && props['GoogleEventIDs'].type === 'rich_text') {
      const richText = props['GoogleEventIDs'].rich_text;
      if (richText.length > 0) {
        googleEventIds = richText[0].plain_text;
      }
    }
    
    // last_synced
    let lastSynced: string | null = null;
    if ('last_synced' in props && props['last_synced'].type === 'date' && props['last_synced'].date) {
      lastSynced = props['last_synced'].date.start;
    }
    
    return {
      id: page.id,
      title,
      archived: page.archived,
      createdTime: page.created_time,
      lastEditedTime: page.last_edited_time,
      date,
      assignees,
      googleEventIds,
      lastSynced,
    };
    
  } catch (error) {
    console.error('❌ Notionページ取得エラー:', error);
    return null;
  }
}

/**
 * Notion日付をGoogleイベント用に変換
 */
function parseNotionDate(date: { start: string | null; end: string | null }): {
  start: string;
  end: string;
  isAllDay: boolean;
} {
  const startStr = date.start!;
  const hasTime = startStr.includes('T');
  
  // 終日イベント判定: 時間なし
  if (!hasTime) {
    const start = startStr;
    let end: string;
    
    if (date.end) {
      // 複数日: Notion終了日の翌日（Google Calendar仕様）
      const endDate = new Date(date.end);
      endDate.setDate(endDate.getDate() + 1);
      end = endDate.toISOString().split('T')[0];
    } else {
      // 単一日: 開始日の翌日
      const endDate = new Date(start);
      endDate.setDate(endDate.getDate() + 1);
      end = endDate.toISOString().split('T')[0];
    }
    
    return {
      start,
      end,
      isAllDay: true,
    };
  }
  
  // 時間指定イベント
  const startDate = new Date(startStr);
  let endDate: Date;
  
  if (date.end) {
    endDate = new Date(date.end);
  } else {
    // 終了時間がない場合は1時間後
    endDate = new Date(startDate.getTime() + 60 * 60 * 1000);
  }
  
  return {
    start: startDate.toISOString(),
    end: endDate.toISOString(),
    isAllDay: false,
  };
}

/**
 * NotionにGoogleEventIDsを書き戻し（互換性のため）
 */
async function updateNotionGoogleEventIds(pageId: string, eventIds: string): Promise<void> {
  try {
    const notion = getNotionClient();
    await notion.pages.update({
      page_id: pageId,
      properties: {
        GoogleEventIDs: {
          rich_text: [{ text: { content: eventIds } }],
        },
      },
    });
    console.log(`✅ NotionにGoogleEventIDs書き戻し完了`);
  } catch (error) {
    console.error('❌ NotionへのGoogleEventIDs書き戻しエラー:', error);
  }
}

/**
 * NotionにMeet URLを書き戻し
 */
async function updateNotionMeetUrl(pageId: string, meetUrl: string): Promise<void> {
  try {
    const notion = getNotionClient();
    await notion.pages.update({
      page_id: pageId,
      properties: {
        'meet_URL': {
          url: meetUrl,
        },
      },
    });
    console.log(`✅ NotionにMeet URL書き戻し完了: ${meetUrl}`);
  } catch (error) {
    console.error('❌ NotionへのMeet URL書き戻しエラー:', error);
  }
}

