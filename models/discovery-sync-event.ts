import { and, countDistinct, eq, gte, isNull, lt, lte, or, sql } from "drizzle-orm";
import { database } from "@/database";
import {
  discoveryEventsTable as events, discoverySyncEventsTable as sync, discoverySyncCursorsTable as cursors,
  searchIndexesTable as indexes, trendingQueriesTable as trending,
} from "@/database/schema";
import { rawDeleteDocument, rawUpsertDocument, type DocumentInput } from "@/models/search-document";
import type { SyncEventInput } from "@/schemas/sync";
import type { Application } from "@/utils/constant";

export async function rawIngestDocuments(events: SyncEventInput[], application: Application) {
  return database.transaction(async (tx) => {
    for (const event of events) {
      const document = event.document ?? {};
      const [accepted] = await tx.insert(sync).values({
        application, eventId: event.id, resourceType: event.resourceType, resourceId: event.resourceId,
        revision: event.revision, operation: event.operation, document,
      }).onConflictDoUpdate({
        target: [sync.application, sync.eventId], set: { eventId: event.id },
        setWhere: and(
          eq(sync.resourceType, event.resourceType), eq(sync.resourceId, event.resourceId),
          eq(sync.revision, event.revision), eq(sync.operation, event.operation),
          eq(sync.document, sql`${JSON.stringify(document)}::jsonb`),
        ),
      }).returning({ id: sync.eventId });
      if (!accepted) throw new Error("sync_idempotency_conflict");
    }
    return { accepted: events.length };
  });
}

export async function rawSyncNextDocument() {
  let eventKey: { id: string; application: string } | undefined;
  try {
    return await database.transaction(async (tx) => {
      const [event] = await tx.select().from(sync)
        .where(and(eq(sync.status, "pending"), lte(sync.scheduledAt, sql`now()`)))
        .orderBy(sync.scheduledAt, sync.eventId).limit(1).for("update", { skipLocked: true });
      if (!event) return { processed: 0 };
      eventKey = { id: event.eventId, application: event.application };
      const { application, resourceType, resourceId } = event;
      const lockKey = JSON.stringify([application, resourceType, resourceId]);
      await tx.select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${lockKey},0))` })
        .from(sql`(values (1)) as lock_scope(value)`);
      const [cursor] = await tx.select({ revision: sql<string>`${cursors.revision}::text` }).from(cursors).where(and(
        eq(cursors.application, application), eq(cursors.resourceType, resourceType), eq(cursors.resourceId, resourceId),
      ));
      if (BigInt(cursor?.revision ?? 0) < BigInt(event.revision)) {
        if (event.operation === "upsert")
          await rawUpsertDocument(application, resourceType, resourceId, event.document as DocumentInput, tx);
        else
          await rawDeleteDocument(application, resourceType, resourceId, tx, true);
        await tx.insert(cursors).values({ application, resourceType, resourceId, revision: event.revision })
          .onConflictDoUpdate({
            target: [cursors.application, cursors.resourceType, cursors.resourceId], set: { revision: event.revision },
          });
      }
      await tx.update(sync).set({ status: "completed", completedAt: sql`now()` })
        .where(and(eq(sync.application, application), eq(sync.eventId, event.eventId)));
      return { processed: 1 };
    });
  } catch {
    if (eventKey)
      await database.update(sync).set({
        attempts: sql`${sync.attempts}+1`,
        status: sql`case when ${sync.attempts} >= 4 then 'failed' else 'pending' end`,
        scheduledAt: sql`now()+interval '5 minutes'`, error: "index_failed",
      }).where(and(eq(sync.eventId, eventKey.id), eq(sync.application, eventKey.application), eq(sync.status, "pending")));
    return { processed: 0, failed: true };
  }
}

export async function rawAggregateTrending() {
  // Fixed hourly publication window and per-user-per-query caps reduce trivial inflation.
  const bounds = database.$with("bounds").as(
    database.select({ start: sql<Date>`date_trunc('hour',now())`.as("window_start") })
      .from(sql`(values (1)) as window_scope(value)`),
  );
  const phrase = sql<string>`${events.context}->>'query'`;
  const uniqueSessions = countDistinct(events.sessionId);
  const queries = database.$with("queries").as(
    database.select({ indexId: indexes.id, phrase: phrase.as("phrase"), count: uniqueSessions.as("query_count") })
      .from(events).innerJoin(indexes, and(
        eq(indexes.application, events.application), or(isNull(events.resourceType), eq(indexes.resourceType, events.resourceType)),
      )).crossJoin(bounds).where(and(
        eq(events.type, "search"), gte(events.occurredAt, sql`${bounds.start}-interval '24 hours'`),
        lt(events.occurredAt, sql`${bounds.start}`), eq(indexes.isEnabled, true), sql`length(${phrase}) between 2 and 120`,
      )).groupBy(indexes.id, phrase).having(gte(uniqueSessions, 3)),
  );
  const rows = await database.with(bounds, queries).insert(trending).select(
    database.select({
      indexId: queries.indexId, normalizedQuery: queries.phrase, queryCount: queries.count,
      score: sql<string>`ln(1+${queries.count})`.as("score"),
      windowStartedAt: bounds.start, windowEndedAt: sql<Date>`${bounds.start}+interval '1 hour'`.as("window_end"),
    }).from(queries).crossJoin(bounds),
  ).onConflictDoUpdate({
    target: [trending.indexId, trending.normalizedQuery, trending.windowStartedAt, trending.windowEndedAt],
    set: { queryCount: sql`excluded.query_count`, score: sql`excluded.score`, updatedAt: sql`now()` },
  }).returning({ id: trending.id });
  return { aggregated: rows.length };
}
