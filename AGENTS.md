# AGENTS.md - AI Assistant Guide

This document provides context for AI coding assistants (Claude, Cursor, Copilot, etc.) working with this codebase.

## Project Overview

**notion-gcal-sync-for-distribution** is a bidirectional sync system between Notion databases and Google Calendar, deployed as Google Cloud Run services. A single codebase serves three Cloud Run services that are distinguished by the `K_SERVICE` environment variable and request headers.

## Codebase Structure

```
src/
├── index.ts                          # Express server, request routing
├── clients/
│   ├── index.ts                      # Client initialization orchestrator
│   ├── firestore.ts                  # Firestore singleton client
│   ├── google.ts                     # Google Calendar & Admin API (domain-wide delegation)
│   ├── notion.ts                     # Notion API client + user cache
│   └── secrets.ts                    # GCP Secret Manager accessor
├── handlers/
│   ├── notionWebhook.ts              # Notion → Google Calendar sync
│   ├── googlePush.ts                 # Google Calendar → Notion sync
│   └── renewWatch.ts                 # Calendar events.watch renewal
├── models/
│   └── types.ts                      # TypeScript interfaces for Firestore documents
└── repositories/
    ├── pageMappingRepository.ts      # PageMapping + ICalUidMapping + InstanceMapping CRUD
    ├── userSyncStateRepository.ts    # User syncToken management
    └── watchChannelRepository.ts     # Watch channel lifecycle
```

## Data Flow

### Notion → Google Calendar (notionwebhook)

1. Notion sends webhook to `POST /` with `{ type, entity }` payload
2. `handleNotionWebhook` dispatches by event type (`page.created`, `page.properties_updated`, `page.deleted`)
3. For create/update: fetches page details via Notion API, builds Google Calendar event with attendees
4. Creates/updates event on organizer's calendar via domain-wide delegation
5. Saves mapping to Firestore (`pageMappings` + `icalUidMappings`)
6. Writes back `GoogleEventIDs` and `meet_URL` to Notion

### Google Calendar → Notion (calendarpush)

1. Google sends push notification to `POST /` with `X-Goog-Channel-ID` header
2. `handleGooglePush` identifies user from channel ID (stored in Firestore)
3. Uses incremental sync (`syncToken`) to fetch only changed events
4. For each event: looks up mapping via multiple strategies (extendedProperties → instanceKey → iCalUID → eventId → description)
5. Handles declined attendees (remove from Notion assignees) and cancelled events (archive Notion task if organizer cancelled)
6. Creates new Notion tasks for unmapped events

### Watch Renewal (renewwatch)

1. Cloud Scheduler triggers `POST /` or `POST /renew-watch`
2. Fetches all workspace users via Admin Directory API
3. For each user: sets up `events.watch` with 7-day TTL (skips if >24h remaining)
4. Stores channel info in Firestore `watchChannels`

## Firestore Data Model

### `pageMappings/{notionPageId}`
Core mapping between Notion pages and Google Calendar events.
- `organizerEmail`: Calendar account that owns the event
- `organizerEventId`: Event ID on organizer's calendar
- `organizerICalUID`: For cross-user event lookup
- `instanceKey`: For recurring event instances (`{iCalUID}:{YYYY-MM-DD}`)
- `lastWriteSource` / `lastWriteAt`: Loop prevention flags
- `googleWritable`: Set to `false` when write permission is denied (e.g., external organizer)

### `icalUidMappings/{iCalUID}`
Reverse index for non-recurring events. Maps iCalUID → notionPageId.

### `instanceMappings/{instanceKey}`
Reverse index for recurring event instances. Maps `{iCalUID}:{startDate}` → notionPageId.

### `userSyncState/{userEmail}`
Stores Google Calendar incremental sync tokens per user.

### `watchChannels/{channelId}`
Tracks active `events.watch` channels. `channelId` is `base64url(userEmail)`.

## Loop Prevention Mechanism

Bidirectional sync creates a risk of infinite loops (Notion change → Google update → Notion update → ...). This is prevented by:

1. **`lastWriteSource` + `lastWriteAt` flags**: Each sync writes which side (`google` or `notion`) last modified the mapping and when. If the same side wrote within 120 seconds, the update is skipped.
2. **`extendedProperties.shared.syncSource`**: Google Calendar events created from Notion have `syncSource: 'notion'` in extended properties. Recent updates from Notion-originated events are skipped on the Google → Notion path.
3. **`googleWritable` flag**: When a 403 error occurs (no write permission), the flag is set to `false` to permanently skip future writes to that event.

## Recurring Event Handling

Recurring events use a special `instanceKey` pattern (`{iCalUID}:{startDate}`) instead of plain `iCalUID` lookup, because all instances of a recurring event share the same `iCalUID`. Each instance gets its own Notion task and its own mapping via `instanceMappings`.

## Notion Property Names (Hardcoded)

The following Notion database property names are hardcoded in the source:
- `Name` (Title) — task title
- `日付` (Date) — date/time
- `担当` (People) — assignees
- `GoogleEventIDs` (Rich Text) — internal sync ID
- `meet_URL` (URL) — Google Meet link
- `last_synced` (Date) — last sync timestamp

To use different property names, modify `src/handlers/notionWebhook.ts` (function `getNotionPageDetails`) and `src/handlers/googlePush.ts` (functions `createNotionTaskFromEvent`, `updateNotionFromGoogleEvent`, `removeAssigneeFromNotion`).

## Environment Variables

All required environment variables must be set. There are no hardcoded defaults for security-sensitive values:

| Variable | Required | Purpose |
|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | Yes | GCP project ID for Firestore and Secret Manager |
| `NOTION_DB_ID` | Yes | Target Notion database ID |
| `NOTION_VERIFICATION_TOKEN` | Yes | Webhook verification token from Notion |
| `ADMIN_EMAIL` | Yes | Google Workspace admin email for Admin API |
| `WORKSPACE_DOMAIN` | Yes | Google Workspace domain (e.g., `example.com`) |
| `CAL_PUSH_URL` | Yes* | URL of the calendarpush Cloud Run service |
| `SYSTEM_START_TIME` | No | ISO 8601 datetime; events before this are ignored |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | No | SA key JSON (alternative to Secret Manager) |
| `NOTION_API_KEY` / `NOTION_TOKEN` | No | Notion token (alternative to Secret Manager) |

## Key Design Decisions

1. **Single event per task**: Even with multiple assignees, only one Google Calendar event is created (on the first assignee's calendar). Others are added as attendees.
2. **Decline keeps task**: When a user declines a calendar invite, they are removed from Notion assignees, but the task persists even with 0 assignees.
3. **Organizer-only deletion**: Only when the event organizer deletes/cancels the event does the Notion task get archived.
4. **Domain-wide delegation**: Uses Google service account with domain-wide delegation to act as each user, enabling per-user calendar access and syncToken management.

## Extension Points

- **Custom property names**: Modify the property name constants in handlers
- **Additional Notion properties**: Add property mappings in `getNotionPageDetails` and `createNotionTaskFromEvent`
- **Custom sync rules**: Modify filter logic in `handlePageCreateOrUpdate` (e.g., change time-based filters)
- **Alternative state store**: Replace Firestore repositories with another database
