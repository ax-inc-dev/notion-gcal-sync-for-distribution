/**
 * WatchChannel リポジトリ（Firestore）
 */

import { getFirestore } from '../clients/firestore';
import { WatchChannel } from '../models/types';
import { FieldValue } from '@google-cloud/firestore';

const COLLECTION = 'watchChannels';

/**
 * channelIdからWatch情報を取得
 */
export async function getWatchChannel(channelId: string): Promise<WatchChannel | null> {
  const db = getFirestore();
  const doc = await db.collection(COLLECTION).doc(channelId).get();
  
  if (!doc.exists) {
    return null;
  }
  
  const data = doc.data()!;
  return {
    channelId: doc.id,
    userEmail: data.userEmail,
    resourceId: data.resourceId,
    expiration: data.expiration?.toDate() || new Date(),
    createdAt: data.createdAt?.toDate() || new Date(),
    updatedAt: data.updatedAt?.toDate() || new Date(),
  };
}

/**
 * ユーザーのWatch channelを取得
 */
export async function getWatchChannelByUser(userEmail: string): Promise<WatchChannel | null> {
  const db = getFirestore();
  
  const snapshot = await db.collection(COLLECTION)
    .where('userEmail', '==', userEmail)
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get();
  
  if (snapshot.empty) {
    return null;
  }
  
  const doc = snapshot.docs[0];
  const data = doc.data();
  return {
    channelId: doc.id,
    userEmail: data.userEmail,
    resourceId: data.resourceId,
    expiration: data.expiration?.toDate() || new Date(),
    createdAt: data.createdAt?.toDate() || new Date(),
    updatedAt: data.updatedAt?.toDate() || new Date(),
  };
}

/**
 * Watch channelを作成/更新
 */
export async function upsertWatchChannel(channel: Omit<WatchChannel, 'createdAt' | 'updatedAt'>): Promise<void> {
  const db = getFirestore();
  const now = new Date();
  
  await db.collection(COLLECTION).doc(channel.channelId).set({
    userEmail: channel.userEmail,
    resourceId: channel.resourceId,
    expiration: channel.expiration,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * Watch channelを削除
 */
export async function deleteWatchChannel(channelId: string): Promise<void> {
  const db = getFirestore();
  await db.collection(COLLECTION).doc(channelId).delete();
}

/**
 * 期限切れのWatch channelを取得
 */
export async function getExpiredWatchChannels(): Promise<WatchChannel[]> {
  const db = getFirestore();
  const now = new Date();
  
  const snapshot = await db.collection(COLLECTION)
    .where('expiration', '<', now)
    .get();
  
  return snapshot.docs.map(doc => {
    const data = doc.data();
    return {
      channelId: doc.id,
      userEmail: data.userEmail,
      resourceId: data.resourceId,
      expiration: data.expiration?.toDate() || new Date(),
      createdAt: data.createdAt?.toDate() || new Date(),
      updatedAt: data.updatedAt?.toDate() || new Date(),
    };
  });
}

/**
 * 全Watch channelを取得
 */
export async function getAllWatchChannels(): Promise<WatchChannel[]> {
  const db = getFirestore();
  const snapshot = await db.collection(COLLECTION).get();
  
  return snapshot.docs.map(doc => {
    const data = doc.data();
    return {
      channelId: doc.id,
      userEmail: data.userEmail,
      resourceId: data.resourceId,
      expiration: data.expiration?.toDate() || new Date(),
      createdAt: data.createdAt?.toDate() || new Date(),
      updatedAt: data.updatedAt?.toDate() || new Date(),
    };
  });
}

/**
 * channelIdからユーザーEmailを取得（push通知の復元用）
 */
export async function getUserEmailFromChannelId(channelId: string): Promise<string | null> {
  // channelIdの命名規則: base64url(email) または直接保存
  const channel = await getWatchChannel(channelId);
  if (channel) {
    return channel.userEmail;
  }
  
  // base64urlデコードを試行
  try {
    const decoded = Buffer.from(channelId, 'base64url').toString('utf8');
    if (decoded.includes('@')) {
      return decoded;
    }
  } catch {
    // デコード失敗は無視
  }
  
  return null;
}

