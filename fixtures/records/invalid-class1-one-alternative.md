---
id: D-2026-10-21-T002-2
task: T-002
date: 2026-10-21
title: TTL-кэш с ключом по URL
class: 1
status: accepted
supersedes: []
files:
  - src/cache.ts
tags:
  - cache
reusable: false
revisit_when: появится второй процесс
model: claude-fable-5-1
confidence: high
human_reviewed: false
---
## Проблема
Внешний API режет после 100 запросов в минуту.

## Альтернативы
### Redis
отвергнута: второй процесс ради одного клиента.
опровергло бы: второй воркер.

## Решение
Map с TTL 60 с.

## Что опровергнет решение
Два процесса приложения.

## Доказательства
test: npm test → exit 0
code: src/cache.ts:12@HEAD

## Не проверено
Ответы больше 1 МБ.
