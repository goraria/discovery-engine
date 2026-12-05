# Discovery API

The discovery service owns a shared search index. It does not read vertical
application databases directly. All API path segments use singular names.

Public reads:

- `GET /discovery/search?application=video&type=video&query=...&limit=20&offset=0`
- `GET /discovery/suggestion?application=video&type=video&query=...`
- `GET /discovery/trending?application=video&type=video`
- `GET /discovery/recommendation?application=video&type=video&id=...`

An optional `facet` and `value` pair filters search results. Public reads return
only documents with `visibility=public` that have not been soft-deleted.

Writes require a Bearer access token issued by Gorth SSO for this service's
audience. Index writes require a machine token with `<application>:discovery:write`.

- `PUT /discovery/document/:type/:id` upserts a document and its facets.
- `PUT /discovery/suggestion/:type` upserts a curated suggestion.
- `POST /discovery/sync` queues index events and returns `202 Accepted`.
- `POST /discovery/event` records an interaction using the application's user write scope.

Submit a delete event to `POST /discovery/sync` with `Content-Type: application/json`:

```json
[
  {
    "id": "313d12b9-98a1-4d74-81a9-8f3ad876a60e",
    "resourceType": "video",
    "resourceId": "video-id",
    "revision": 2,
    "operation": "delete"
  }
]
```

Use a revision greater than the document's previous event revision. Reuse the
same event ID and revision when retrying the same deletion.

The document body accepts `title`, `content`, `keywords`, `canonicalUrl`,
`imageUrl`, `visibility`, `rankingWeight`, `metadata`, `facets`,
`sourceCreatedAt`, and `sourceUpdatedAt`. The authenticated OAuth client,
not the request body, determines the application namespace.

Each vertical application must publish public document changes and deletions
to this API and backfill existing content before its UI can replace local
search. Do not switch an existing search screen to this index while it is
empty. Configure a distinct production resource URL/audience and register it
in SSO; the localhost URL is for local development only.
# discovery-engine
