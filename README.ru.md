# @sh4de/dsh-comem-memory

[English](README.md) | Русский

Интеграция движка когнитивной памяти **comem** в DSH Go: автоматический recall, поиск по сообщению пользователя, опциональное автосохранение ходов, нативная панель и настройки.

## Возможности

- Добавляет протокол Cognitive Memory в системный промпт, когда comem настроен.
- **Авто-память:** при старте/возобновлении сессии и после компакции поднимает обзор памяти.
- **Поиск памяти:** перед шагом модели ищет воспоминания по тексту сообщения пользователя.
- **Автосохранение ходов:** по желанию записывает пару prompt/output завершённого хода через `memory_interaction`.
- **Нативный UI DSH Go:** капсула «Память», панель с последними воспоминаниями и trace, действие «Запомнить» в меню ответа.
- **Настройки:** авто-память, поиск памяти, автосохранение, лимит записей (4/8/12). Локализация: русский, английский, китайский.
- **Команды:** `/memory-recall <запрос>`, `/memory-remember <текст>`.

## Требования

- DSH 0.3.x и DSH Go.
- URL comem должен быть доступен плагину: явный `url` в конфиге плагина, переменная окружения `COMEM_MCP_URL` или автообнаружение записи сервера `comem` в конфиге MCP-плагина (`@sh4de/dsh-mcp-hub` или любого плагина, публикующего `servers` через config-сервис / config-editor).
- Токен comem в DSH credentials (по умолчанию имя `COMEM_MCP_TOKEN`, или `tokenRef` в конфиге плагина). MCP-заголовок может ссылаться на него плейсхолдером: `Authorization: 'Bearer ${credential:COMEM_MCP_TOKEN}'` — плагин резолвит ссылку и никогда не отправляет литеральное значение заголовка.

## Установка

```sh
dsh plugin --profile web add @sh4de/dsh-comem-memory
```

Или через страницу **Plugins** в DSH Go. Плагин работает на стороне движка DSH; на DSH Remote через релей нативные панели могут быть недоступны.

## Настройка

Плагин определяет endpoint comem в таком порядке:

1. `url` в конфиге плагина (явный);
2. переменная окружения `COMEM_MCP_URL`;
3. живой сервис `mcpHub`, если какой-то плагин предоставляет `endpoint(serverName)`;
4. автообнаружение `servers[serverName]` в конфиге любого MCP-плагина — сначала `@sh4de/dsh-mcp-hub` через config-сервис, затем любая строка `configEditor`. Поддерживаются обе формы записи:
   - классическая: `{ enabled, transport: 'streamable-http', url, headers }`;
   - hub: `{ mcp: { headers, path }, upstreams: [{ type: 'direct', url } | { type: 'ssh', …, localPort }] }` — используется активный в snapshot хаб'а апстрим, иначе первый пригодный; SSH-апстрим требует явный `localPort` (адрес туннеля `http://127.0.0.1:<localPort>`).

`serverName` (по умолчанию `comem`) — имя записи сервера для автообнаружения. Токен читается из credentials (`ctx.credentials.resolve`) с fallback на переменную окружения с именем `tokenRef` (или ссылку, найденную в заголовке `Authorization: 'Bearer ${credential:REF}'`, или `COMEM_MCP_TOKEN` по умолчанию). Можно переопределить в конфиге плагина:

```yaml
- id: dsh-comem-memory
  name: '@sh4de/dsh-comem-memory'
  config:
    url: http://comem.example:7333
    serverName: comem
    tokenRef: COMEM_MCP_TOKEN
    namespace: /gitverse.ru/llms/comem
```

`namespace` необязателен: без него используется домашний namespace актора comem.

## Безопасность

- Токен не хранится в пакете и не попадает в панель/логи.
- Результаты recall считаются недоверенным контекстом и передаются в `<comem-data>`.
- Автосохранение выключено по умолчанию.

## Ссылки

- [comem на GitVerse](https://gitverse.ru/llms/comem) — движок когнитивной памяти, с которым работает плагин.
- npm: https://www.npmjs.com/package/@sh4de/dsh-comem-memory

## Лицензия

MIT
