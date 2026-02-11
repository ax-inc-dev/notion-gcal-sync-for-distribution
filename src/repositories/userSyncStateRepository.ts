/**
 * UserSyncState リポジトリ（Firestore）
 */

import { getFirestore } from '../clients/firestore';
import { UserSyncState } from '../models/types';
import { FieldValue } from '@google-cloud/firestore';

const COLLECTION = 'userSyncState';

/**
 * ユーザーのsyncTokenを取得
 */
export async function getUserSyncState(userEmail: string): Promise<UserSyncState | null> {
  const db = getFirestore();
  const doc = await db.collection(COLLECTION).doc(userEmail).get();
  
  if (!doc.exists) {
    return null;
  }
  
  const data = doc.data()!;
  return {
    userEmail: doc.id,
    syncToken: data.syncToken || null,
    updatedAt: data.updatedAt?.toDate() || new Date(),
  };
}

/**
 * ユーザーのsyncTokenを更新
 */
export async function updateUserSyncToken(userEmail: string, syncToken: string): Promise<void> {
  const db = getFirestore();
  
  await db.collection(COLLECTION).doc(userEmail).set({
    syncToken,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

/**
 * ユーザーのsyncTokenをクリア（フル同期が必要な場合）
 */
export async function clearUserSyncToken(userEmail: string): Promise<void> {
  const db = getFirestore();
  
  await db.collection(COLLECTION).doc(userEmail).set({
    syncToken: null,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

/**
 * 全ユーザーのsyncStateを取得
 */
export async function getAllUserSyncStates(): Promise<UserSyncState[]> {
  const db = getFirestore();
  const snapshot = await db.collection(COLLECTION).get();
  
  return snapshot.docs.map(doc => {
    const data = doc.data();
    return {
      userEmail: doc.id,
      syncToken: data.syncToken || null,
      updatedAt: data.updatedAt?.toDate() || new Date(),
    };
  });
}

