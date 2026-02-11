/**
 * PageMapping リポジトリ（Firestore）
 */

import { getFirestore } from '../clients/firestore';
import { PageMapping, ICalUidMapping, InstanceMapping } from '../models/types';
import { Firestore, FieldValue } from '@google-cloud/firestore';

const COLLECTION_PAGE_MAPPINGS = 'pageMappings';
const COLLECTION_ICALUID_MAPPINGS = 'icalUidMappings';
const COLLECTION_INSTANCE_MAPPINGS = 'instanceMappings';

/**
 * NotionページIDでマッピングを取得
 */
export async function getPageMappingByNotionId(notionPageId: string): Promise<PageMapping | null> {
  const db = getFirestore();
  const doc = await db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId).get();
  
  if (!doc.exists) {
    return null;
  }
  
  const data = doc.data()!;
  return {
    notionPageId: doc.id,
    organizerEmail: data.organizerEmail,
    organizerEventId: data.organizerEventId,
    organizerICalUID: data.organizerICalUID,
    instanceKey: data.instanceKey,
    isRecurringInstance: data.isRecurringInstance,
    lastWriteSource: data.lastWriteSource,
    lastWriteAt: data.lastWriteAt?.toDate(),
    googleWritable: data.googleWritable,
    eventOrganizerEmail: data.eventOrganizerEmail,
    createdAt: data.createdAt?.toDate() || new Date(),
    updatedAt: data.updatedAt?.toDate() || new Date(),
  };
}

/**
 * iCalUIDでマッピングを取得（参加者側からの逆引き）
 */
export async function getPageMappingByICalUID(iCalUID: string): Promise<PageMapping | null> {
  const db = getFirestore();
  
  // まずiCalUidMappingsから検索
  const icalDoc = await db.collection(COLLECTION_ICALUID_MAPPINGS).doc(iCalUID).get();
  
  if (!icalDoc.exists) {
    return null;
  }
  
  const icalData = icalDoc.data()!;
  return getPageMappingByNotionId(icalData.notionPageId);
}

/**
 * GoogleEventIDでマッピングを取得
 */
export async function getPageMappingByEventId(eventId: string): Promise<PageMapping | null> {
  const db = getFirestore();
  
  const snapshot = await db.collection(COLLECTION_PAGE_MAPPINGS)
    .where('organizerEventId', '==', eventId)
    .limit(1)
    .get();
  
  if (snapshot.empty) {
    return null;
  }
  
  const doc = snapshot.docs[0];
  const data = doc.data();
  return {
    notionPageId: doc.id,
    organizerEmail: data.organizerEmail,
    organizerEventId: data.organizerEventId,
    organizerICalUID: data.organizerICalUID,
    instanceKey: data.instanceKey,
    isRecurringInstance: data.isRecurringInstance,
    lastWriteSource: data.lastWriteSource,
    lastWriteAt: data.lastWriteAt?.toDate(),
    googleWritable: data.googleWritable,
    eventOrganizerEmail: data.eventOrganizerEmail,
    createdAt: data.createdAt?.toDate() || new Date(),
    updatedAt: data.updatedAt?.toDate() || new Date(),
  };
}

/**
 * インスタンスキーでマッピングを取得（繰り返しイベントのインスタンス用）
 */
export async function getPageMappingByInstanceKey(instanceKey: string): Promise<PageMapping | null> {
  const db = getFirestore();
  
  // instanceMappingsから検索
  const instanceDoc = await db.collection(COLLECTION_INSTANCE_MAPPINGS).doc(instanceKey).get();
  
  if (!instanceDoc.exists) {
    return null;
  }
  
  const instanceData = instanceDoc.data()!;
  return getPageMappingByNotionId(instanceData.notionPageId);
}

/**
 * マッピングを作成（トランザクションで二重作成防止）
 * 繰り返しインスタンスの場合はinstanceMappingsを使用し、icalUidMappingsは作成しない
 */
export async function createPageMapping(mapping: Omit<PageMapping, 'createdAt' | 'updatedAt'>): Promise<PageMapping> {
  const db = getFirestore();
  const now = new Date();
  
  const pageRef = db.collection(COLLECTION_PAGE_MAPPINGS).doc(mapping.notionPageId);
  const icalRef = db.collection(COLLECTION_ICALUID_MAPPINGS).doc(mapping.organizerICalUID);
  const instanceRef = mapping.instanceKey 
    ? db.collection(COLLECTION_INSTANCE_MAPPINGS).doc(mapping.instanceKey)
    : null;
  
  await db.runTransaction(async (transaction) => {
    // ページマッピングの重複チェック
    const pageDoc = await transaction.get(pageRef);
    if (pageDoc.exists) {
      throw new Error(`PageMapping already exists: ${mapping.notionPageId}`);
    }
    
    // インスタンスマッピングの重複チェック（繰り返しイベントの場合）
    if (instanceRef) {
      const instanceDoc = await transaction.get(instanceRef);
      if (instanceDoc.exists) {
        throw new Error(`InstanceMapping already exists: ${mapping.instanceKey}`);
      }
    } else {
      // 非繰り返しイベントの場合: iCalUIDの重複チェック
      const icalDoc = await transaction.get(icalRef);
      if (icalDoc.exists) {
        throw new Error(`ICalUidMapping already exists: ${mapping.organizerICalUID}`);
      }
    }
    
    const pageData: any = {
      organizerEmail: mapping.organizerEmail,
      organizerEventId: mapping.organizerEventId,
      organizerICalUID: mapping.organizerICalUID,
      createdAt: now,
      updatedAt: now,
    };
    
    // 繰り返しインスタンスの場合、追加フィールドを設定
    if (mapping.instanceKey) {
      pageData.instanceKey = mapping.instanceKey;
      pageData.isRecurringInstance = true;
    }
    
    transaction.set(pageRef, pageData);
    
    // 繰り返しインスタンスの場合: instanceMappingsを作成
    // 通常イベントの場合: icalUidMappingsを作成
    if (instanceRef) {
      const instanceData = {
        notionPageId: mapping.notionPageId,
        organizerEmail: mapping.organizerEmail,
        organizerEventId: mapping.organizerEventId,
        iCalUID: mapping.organizerICalUID,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(instanceRef, instanceData);
    } else {
      const icalData = {
        notionPageId: mapping.notionPageId,
        organizerEmail: mapping.organizerEmail,
        organizerEventId: mapping.organizerEventId,
        createdAt: now,
        updatedAt: now,
      };
      transaction.set(icalRef, icalData);
    }
  });
  
  return {
    ...mapping,
    isRecurringInstance: !!mapping.instanceKey,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * マッピングを更新
 */
export async function updatePageMapping(
  notionPageId: string,
  updates: Partial<Pick<PageMapping, 'organizerEventId' | 'organizerICalUID' | 'lastWriteSource' | 'googleWritable' | 'eventOrganizerEmail'>>
): Promise<void> {
  const db = getFirestore();
  
  const updateData: any = {
    ...updates,
    updatedAt: FieldValue.serverTimestamp(),
  };
  
  // lastWriteSourceが設定される場合はlastWriteAtも更新
  if (updates.lastWriteSource) {
    updateData.lastWriteAt = FieldValue.serverTimestamp();
  }
  
  await db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId).update(updateData);
}

/**
 * 同期制御フラグを更新（lastWriteSource/lastWriteAt）
 */
export async function updateSyncFlags(
  notionPageId: string,
  source: 'google' | 'notion'
): Promise<void> {
  const db = getFirestore();
  
  await db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId).update({
    lastWriteSource: source,
    lastWriteAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/**
 * Googleへの書き込み可否フラグを更新
 */
export async function setGoogleWritable(
  notionPageId: string,
  writable: boolean
): Promise<void> {
  const db = getFirestore();
  
  await db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId).update({
    googleWritable: writable,
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/**
 * 最後の書き込みから指定秒数以内かチェック（ループ防止用）
 */
export function isRecentlyWrittenBy(mapping: PageMapping | null, source: 'google' | 'notion', thresholdSeconds: number = 120): boolean {
  if (!mapping || !mapping.lastWriteSource || !mapping.lastWriteAt) {
    return false;
  }
  
  if (mapping.lastWriteSource !== source) {
    return false;
  }
  
  const timeDiff = (Date.now() - mapping.lastWriteAt.getTime()) / 1000;
  return timeDiff < thresholdSeconds;
}

/**
 * マッピングを削除
 * 繰り返しインスタンスの場合はinstanceMappingsを削除、通常はicalUidMappingsを削除
 */
export async function deletePageMapping(notionPageId: string): Promise<void> {
  const db = getFirestore();
  
  // まず既存のマッピングを取得して関連データも削除
  const existing = await getPageMappingByNotionId(notionPageId);
  
  const batch = db.batch();
  batch.delete(db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId));
  
  if (existing?.instanceKey) {
    // 繰り返しインスタンスの場合: instanceMappingsを削除
    batch.delete(db.collection(COLLECTION_INSTANCE_MAPPINGS).doc(existing.instanceKey));
  } else if (existing?.organizerICalUID) {
    // 通常イベントの場合: icalUidMappingsを削除
    batch.delete(db.collection(COLLECTION_ICALUID_MAPPINGS).doc(existing.organizerICalUID));
  }
  
  await batch.commit();
}

/**
 * マッピングが存在するかチェック
 */
export async function pageMappingExists(notionPageId: string): Promise<boolean> {
  const db = getFirestore();
  const doc = await db.collection(COLLECTION_PAGE_MAPPINGS).doc(notionPageId).get();
  return doc.exists;
}

