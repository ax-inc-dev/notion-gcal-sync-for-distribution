/**
 * Cloud Firestore クライアント
 */

import { Firestore } from '@google-cloud/firestore';

let firestoreInstance: Firestore | null = null;

export function initializeFirestore(): Firestore {
  if (!firestoreInstance) {
    firestoreInstance = new Firestore({
      projectId: process.env.GOOGLE_CLOUD_PROJECT,
    });
  }
  return firestoreInstance;
}

export function getFirestore(): Firestore {
  if (!firestoreInstance) {
    return initializeFirestore();
  }
  return firestoreInstance;
}

