# core/query

Типизированный QueryApi поверх SQLite (`api_version`): `getReviews(filters)`,
`getCoverage(appKey)`, `getTopicStats(...)`, `compareSelections/runs`,
`exportCSV`. Числа считает только он — LLM проценты не считает.

Фундамент — `../db/reviews.js`.
