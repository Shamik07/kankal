# Kankal AI API Contract

All `/v1/*` endpoints require `Authorization: Bearer <OIDC RS256 JWT>` matching `KANKAL_OIDC_ISSUER`, `KANKAL_OIDC_AUDIENCE`, and `KANKAL_ALLOWED_SUBJECTS`.

## Endpoints

- `GET /live`: Returns `200 {"status": "ok"}`.
- `GET /ready`: Returns `200 {"status": "ready"}` when OIDC JWKS and the AI provider are initialized, or `503 {"status": "not_ready"}`.
- `GET /docs`: Offline Scalar interactive OpenAPI reference.
- `POST /v1/generate/stream`: Accepts `{"prompt": "...", "system_instruction": null, "max_output_tokens": 1024}` and streams SSE `delta` and `completed` events.
- `POST /v1/extract`: Accepts `{"text": "...", "focus": null}` and returns `ExtractBriefResponse` containing a schema-validated `BriefExtraction` (`summary`, `actions`, `tags`) and token counts.
