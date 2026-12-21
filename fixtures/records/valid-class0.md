---
id: D-2026-10-18-T002
task: T-002
date: 2026-10-18
title: Map с TTL внутри процесса вместо Redis
class: 0
status: accepted
supersedes: []
files:
  - src/cache.ts
tags:
  - cache
reusable: false
revisit_when: ""
model: claude-fable-5-1
confidence: medium
human_reviewed: false
---
## Решение
Кэш в Map с TTL 60 с внутри процесса: один процесс, перезапуск сбрасывает кэш, это приемлемо.

## Доказательства
test: npm test → exit 0 · 8 passed
