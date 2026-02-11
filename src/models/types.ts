/**
 * Firestore & アプリケーション共通の型定義
 */

/**
 * NotionページID → GoogleイベントIDのマッピング
 * Firestore: pageMappings/{notionPageId}
 */
export interface PageMapping {
  notionPageId: string;
  organizerEmail: string;      // 作成時の担当先頭（固定）
  organizerEventId: string;    // 主催者カレンダー上のイベントID
  organizerICalUID: string;    // iCalUID（参加者側から逆引き用）
  instanceKey?: string;        // 繰り返しインスタンスキー（iCalUID:startDate）
  isRecurringInstance?: boolean; // 繰り返しイベントのインスタンスかどうか
  // 同期制御用フラグ
  lastWriteSource?: 'google' | 'notion';  // 最後に書き込んだ側（ループ防止用）
  lastWriteAt?: Date;          // 最後に書き込んだ時刻
  googleWritable?: boolean;    // Googleへの書き込み可否（403等でfalse化）
  eventOrganizerEmail?: string; // イベントの実際の主催者（外部招待の場合は外部メール）
  createdAt: Date;
  updatedAt: Date;
}

/**
 * GoogleイベントのiCalUID → NotionページIDの逆引きインデックス
 * Firestore: icalUidMappings/{iCalUID}
 */
export interface ICalUidMapping {
  iCalUID: string;
  notionPageId: string;
  organizerEmail: string;
  organizerEventId: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 繰り返しインスタンスキー → NotionページIDの逆引きインデックス
 * Firestore: instanceMappings/{instanceKey}
 * instanceKey = "{iCalUID}:{startDate}" の形式
 */
export interface InstanceMapping {
  instanceKey: string;
  notionPageId: string;
  organizerEmail: string;
  organizerEventId: string;
  iCalUID: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * ユーザーごとの同期状態
 * Firestore: userSyncState/{userEmail}
 */
export interface UserSyncState {
  userEmail: string;
  syncToken: string | null;    // Google Calendar増分同期トークン
  updatedAt: Date;
}

/**
 * Watch Channel情報
 * Firestore: watchChannels/{channelId}
 */
export interface WatchChannel {
  channelId: string;
  userEmail: string;
  resourceId: string;
  expiration: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Notionページの詳細（同期処理用）
 */
export interface NotionPageDetails {
  id: string;
  title: string;
  archived: boolean;
  createdTime: string;
  lastEditedTime: string;
  date: {
    start: string | null;
    end: string | null;
  } | null;
  assignees: Array<{
    id: string;
    name: string;
    email: string | null;
  }>;
  googleEventIds: string | null;  // 既存のGoogleEventIDsフィールド
  lastSynced: string | null;
}

/**
 * Googleイベントの同期用データ
 */
export interface GoogleEventData {
  id: string;
  iCalUID: string;
  summary: string;
  start: {
    dateTime?: string;
    date?: string;
  };
  end: {
    dateTime?: string;
    date?: string;
  };
  attendees: Array<{
    email: string;
    responseStatus: string;
  }>;
  organizer: {
    email: string;
  };
  status: string;
  conferenceData?: {
    entryPoints?: Array<{
      uri: string;
      entryPointType: string;
    }>;
  };
  extendedProperties?: {
    shared?: {
      notionPageId?: string;
      syncSource?: string;
    };
  };
}

