# dashboard/standalone

Standalone-режим дашборда **не является отдельной оболочкой в этой папке** —
он реализован прямо в `../page/index.html`: минимальный шелл (шапка с брендом
«Отклик», статус-строка `#otk-shell-status`, переключатель тёмной темы) плюс
тот же корень `#dashboard.workspace-section.app-panel`, что и при встраивании
в живой Платон. `dashboard.js` сам определяет standalone-режим по наличию
`#otk-shell-status` и вызывает `loadDashboard()` из `index.html` на
`DOMContentLoaded` (в Платоне это делает `activatePanel`).

Запуск: `node dashboard/server.js` → открывать корень сервера в браузере
(сервер отдаёт `page/index.html` как статик). Никакого хеш-роутинга и
сайдбара 272px в этой папке нет — та идея из раннего черновика §10.1
не пошла в реализацию.
