# core/query

Типизированный QueryApi поверх SQLite (`api_version`): `getReviews(filters)`,
`getCoverage(appKey)`, `getTopicStats(...)`, `compareSelections/runs`,
`exportCSV`. Числа считает только он — LLM проценты не считает.

Реализуется на этапе 3 (см. `../../PLAN.md`, §9). Фундамент — `../db/reviews.js`.
