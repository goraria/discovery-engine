import { and, count, desc, eq, exists, gt, isNull, max, ne, or, sql } from "drizzle-orm"
import { database } from "@/database"
import {
  discoveryEventsTable as events, searchDocumentsTable as documents, searchDocumentFacetsTable as facets,
  searchIndexesTable as indexes, searchSuggestionsTable as suggestions, trendingQueriesTable as trending,
} from "@/database/schema"
import type { Application } from "@/utils/constant"

export type DiscoveryTransaction = Parameters<Parameters<typeof database.transaction>[0]>[0]

export interface DocumentInput {
  title: string
  content?: string | null
  keywords?: string[]
  canonicalUrl?: string | null
  imageUrl?: string | null
  visibility?: "public" | "private" | "unlisted"
  rankingWeight?: number
  metadata?: Record<string, unknown>
  facets?: Record<string, string[]>
  sourceCreatedAt?: string | null
  sourceUpdatedAt?: string | null
}

export interface PageInput {
  application: Application
  type?: string
  limit: number
  offset: number
}

export interface SearchInput extends PageInput {
  query: string
  facet?: string
  value?: string
}

function page<T>(data: T[], total: number, limit: number, offset: number) {
  return {
    data,
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + data.length < total,
      nextOffset: offset + data.length < total ? offset + data.length : null,
    },
  }
}

export async function rawUpsertDocument(
  application: Application,
  type: string,
  id: string,
  input: DocumentInput,
  connection?: DiscoveryTransaction,
) {
  if (!connection)
    return database.transaction((tx): Promise<{ id: string; application: Application; type: string; resourceId: string }> =>
      rawUpsertDocument(application, type, id, input, tx))
  const [index] = await connection.insert(indexes).values({ application, resourceType: type, name: `${application}:${type}` })
    .onConflictDoUpdate({ target: [indexes.application, indexes.resourceType], set: { updatedAt: sql`now()` } })
    .returning({ id: indexes.id })
  if (!index) throw new Error("search_index_write_failed")
  const keywords = input.keywords ?? []
  const keywordText = sql`array_to_string(${sql.param(keywords, documents.keywords)}::text[], ' ')`
  const data = {
    title: input.title, content: input.content ?? null, keywords,
    canonicalUrl: input.canonicalUrl ?? null, imageUrl: input.imageUrl ?? null,
    visibility: input.visibility ?? "public", rankingWeight: String(input.rankingWeight ?? 1),
    metadata: input.metadata ?? {},
    sourceCreatedAt: sql`${input.sourceCreatedAt ?? null}::timestamp`,
    sourceUpdatedAt: sql`${input.sourceUpdatedAt ?? null}::timestamp`,
    searchVector: sql`setweight(to_tsvector('simple', ${input.title}), 'A') ||
      setweight(to_tsvector('simple', coalesce(${input.content ?? null}, '')), 'B') ||
      setweight(to_tsvector('simple', ${keywordText}), 'A')`,
  }
  const [document] = await connection.insert(documents).values({ indexId: index.id, resourceId: id, ...data })
    .onConflictDoUpdate({ target: [documents.indexId, documents.resourceId], set: {
      ...data, deletedAt: null, indexedAt: sql`now()`, updatedAt: sql`now()`,
    } }).returning({ id: documents.id })
  if (!document) throw new Error("search_document_write_failed")
  await connection.delete(facets).where(eq(facets.documentId, document.id))
  for (const [name, values] of Object.entries(input.facets ?? {}))
    for (const value of values)
      await connection.insert(facets).values({ documentId: document.id, name, value }).onConflictDoNothing()
  return { id: document.id, application, type, resourceId: id }
}

export async function rawDeleteDocument(
  application: Application, type: string, id: string,
  connection: DiscoveryTransaction | typeof database = database, refreshTombstone = false,
) {
  const rows = await connection.update(documents).set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .from(indexes).where(and(
      eq(documents.indexId, indexes.id), eq(indexes.application, application), eq(indexes.resourceType, type),
      eq(documents.resourceId, id), refreshTombstone ? undefined : isNull(documents.deletedAt),
    )).returning({ id: documents.id })
  return rows.length > 0
}

const totalRows = sql<number>`count(*) over()::int`
const documentSelection = {
  resourceId: documents.resourceId, application: indexes.application, type: indexes.resourceType,
  title: documents.title, content: documents.content, canonicalUrl: documents.canonicalUrl,
  imageUrl: documents.imageUrl, metadata: documents.metadata, keywords: documents.keywords,
}
const publicDocument = and(eq(documents.visibility, "public"), isNull(documents.deletedAt))
function enabledIndex(input: PageInput) {
  return and(eq(indexes.application, input.application), eq(indexes.isEnabled, true),
    input.type == null ? undefined : eq(indexes.resourceType, input.type))
}

export async function rawSearch(input: SearchInput) {
  const query = input.query.trim().slice(0, 120)
  if (!query) return page([], 0, input.limit, input.offset)
  const words = sql`websearch_to_tsquery('simple', ${query})`
  const rows = await database.select({
    ...documentSelection, sourceCreatedAt: documents.sourceCreatedAt, sourceUpdatedAt: documents.sourceUpdatedAt, total: totalRows,
  }).from(documents).innerJoin(indexes, eq(indexes.id, documents.indexId)).where(and(
    enabledIndex(input), publicDocument,
    or(sql`${documents.searchVector} @@ ${words}`, sql`position(lower(${query}) in lower(${documents.title})) > 0`),
    input.facet == null ? undefined : exists(database.select({ id: facets.documentId }).from(facets).where(and(
      eq(facets.documentId, documents.id), eq(facets.name, input.facet), eq(facets.value, sql`${input.value ?? null}::text`),
    ))),
  )).orderBy(
    sql`(ts_rank_cd(${documents.searchVector}, ${words}) * ${documents.rankingWeight}::float) desc`,
    sql`${documents.sourceUpdatedAt} desc nulls last`, documents.id,
  ).limit(input.limit).offset(input.offset)
  return page(rows.map(({ total: _total, ...row }) => row), rows[0]?.total ?? 0, input.limit, input.offset)
}

export async function rawSuggestions(input: PageInput & { query: string }) {
  const query = input.query.trim().slice(0, 120)
  if (!query) return page([], 0, input.limit, input.offset)
  const candidate = database.$with("candidate").as(
    database.select({ phrase: suggestions.phrase, weight: suggestions.weight, type: indexes.resourceType })
      .from(suggestions).innerJoin(indexes, eq(indexes.id, suggestions.indexId)).where(enabledIndex(input))
      .unionAll(database.select({ phrase: documents.title, weight: sql<number>`least(1000000, (${documents.rankingWeight} * 10)::int)`.as("weight"), type: indexes.resourceType })
        .from(documents).innerJoin(indexes, eq(indexes.id, documents.indexId)).where(and(enabledIndex(input), publicDocument))),
  )
  const weight = max(candidate.weight)
  const rows = await database.with(candidate).select({ phrase: candidate.phrase, weight, type: candidate.type, total: totalRows })
    .from(candidate).where(sql`position(lower(${query}) in lower(${candidate.phrase})) = 1`)
    .groupBy(candidate.phrase, candidate.type).orderBy(desc(weight), candidate.phrase).limit(input.limit).offset(input.offset)
  return page(rows.map(({ total: _total, ...row }) => row), rows[0]?.total ?? 0, input.limit, input.offset)
}

export async function rawTrending(input: PageInput) {
  const rows = await database.select({
    query: trending.normalizedQuery, queryCount: trending.queryCount, score: trending.score,
    type: indexes.resourceType, total: totalRows,
  }).from(trending).innerJoin(indexes, eq(indexes.id, trending.indexId)).where(and(
    enabledIndex(input), gt(trending.windowEndedAt, sql`now()`),
  )).orderBy(desc(trending.score), desc(trending.queryCount)).limit(input.limit).offset(input.offset)
  return page(rows.map(({ total: _total, ...row }) => row), rows[0]?.total ?? 0, input.limit, input.offset)
}

export async function rawRecommend(input: PageInput & { sourceId?: string }) {
  const source = database.$with("source").as(
    database.select({ keywords: documents.keywords }).from(documents).innerJoin(indexes, eq(indexes.id, documents.indexId))
      .where(and(eq(indexes.application, input.application), eq(indexes.resourceType, sql`${input.type ?? null}::text`),
        eq(documents.resourceId, sql`${input.sourceId ?? null}::text`), publicDocument)).limit(1),
  )
  const sourceWords = database.select({ keywords: source.keywords }).from(source)
  const commonWords = database.select({ total: count() }).from(sql`unnest(${documents.keywords}) as candidate(keyword)`)
    .where(sql`candidate.keyword = any(coalesce((${sourceWords}), array[]::text[]))`)
  const rows = await database.with(source).select({ ...documentSelection, total: totalRows })
    .from(documents).innerJoin(indexes, eq(indexes.id, documents.indexId)).where(and(
      enabledIndex(input), publicDocument, input.sourceId == null ? undefined : ne(documents.resourceId, input.sourceId),
    )).orderBy(
      input.sourceId == null ? sql`0::bigint` : sql`(${commonWords}) desc`,
      desc(documents.rankingWeight), sql`${documents.sourceUpdatedAt} desc nulls last`, documents.id,
    ).limit(input.limit).offset(input.offset)
  return page(rows.map(({ total: _total, ...row }) => row), rows[0]?.total ?? 0, input.limit, input.offset)
}

export async function rawUpsertSuggestion(application: Application, type: string, phrase: string, weight: number) {
  const selection = database.select({
    indexId: indexes.id, phrase: sql<string>`${phrase}::text`.as("phrase"), weight: sql<number>`${weight}::int`.as("weight"),
  }).from(indexes).where(and(eq(indexes.application, application), eq(indexes.resourceType, type)))
  const [row] = await database.insert(suggestions).select(selection).onConflictDoUpdate({
    target: [suggestions.indexId, suggestions.phrase], set: { weight, updatedAt: sql`now()` },
  }).returning({ id: suggestions.id })
  return row ?? null
}

export async function rawRecordEvent(application: Application, subject: string, input: {
  type: "impression" | "click" | "search" | "view" | "conversion" | "feedback"
  resourceType?: string
  resourceId?: string
  value?: number
  query?: string
}) {
  const [row] = await database.insert(events).values({
    application, sessionId: subject, type: input.type, resourceType: input.resourceType ?? null,
    resourceId: input.resourceId ?? null, value: input.value == null ? null : String(input.value),
    context: { query: input.type === "search" ? input.query?.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ") : undefined },
  }).returning({ id: events.id })
  return row
}
