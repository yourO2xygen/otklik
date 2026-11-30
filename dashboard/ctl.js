'use strict';
// dashboard/ctl.js — механика управления сервером дашборда.
//
// Выделено из cli.js (up/down), чтобы агентская библиотека (core/agent/ops.js)
// управляла сервером теми же внутренностями, без дублирования спавна/остановки.
// Печать сообщений остаётся у вызывающего (cli.js); здесь — только действия:
//   serverInfo(root)   — pid-файл + жив ли процесс;
//   findServerUrl(root)— последний URL из .server.log (порт плавающий);
//   startServer(root)  — поднять фон (detached, лог перезаписывается, pid-файл);
//   stopServer(root)   — мягко остановить: POST /shutdown, фоллбэк SIGTERM.
// root — корень скилла (каталог с cli.js/.server.pid/.server.log).

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const pidFileOf = (root) => path.join(root, '.server.pid');
const logFileOf = (root) => path.join(root, '.server.log');

// Жив ли сервер дашборда: pid-файл + проверка сигналом 0. {pid, alive}.
function serverInfo(root) {
  let pid = null;
  let alive = false;
  try {
    pid = Number(fs.readFileSync(pidFileOf(root), 'utf8').trim());
    alive = Number.isInteger(pid) && pid > 0;
    if (alive) process.kill(pid, 0); // бросает, если процесса нет
  } catch (_) {
    alive = false;
  }
  return { pid, alive };
}

// Последний URL из лога: при повторных запусках порт меняется (auto).
function findServerUrl(root) {
  try {
    const log = fs.readFileSync(logFileOf(root), 'utf8');
    const all = log.match(/https?:\/\/[^\s]+/g);
    return all && all.length ? all[all.length - 1] : null;
  } catch (_) {
    return null;
  }
}

// Поднять сервер (переживает выход родителя). Лог перезаписывается начисто:
// findServerUrl() берёт ПОСЛЕДНИЙ url из лога, записи прошлых запусков
// сбивают его (порт auto меняется). Возвращает {pid, logFile} или бросает.
function startServer(root, { port = null } = {}) {
  const serverPath = path.join(root, 'dashboard', 'server.js');
  if (!fs.existsSync(serverPath)) {
    throw new Error('сервер ещё не реализован (dashboard/server.js не найден) — попробуй позже');
  }
  const logFile = logFileOf(root);
  const logFd = fs.openSync(logFile, 'w');
  const env = port ? { ...process.env, PORT: String(port) } : process.env;
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    detached: true, // переживает выход CLI/агентского скрипта
    stdio: ['ignore', logFd, logFd],
    env,
  });
  child.unref();
  fs.closeSync(logFd); // у дочернего процесса своя копия дескриптора
  fs.writeFileSync(pidFileOf(root), String(child.pid), 'utf8');
  return { pid: child.pid, logFile };
}

// Мягко остановить сервер: POST /shutdown (текущий батч доиграет), при
// отказе — SIGTERM по pid-файлу. Итог: {mode: 'none'|'http'|'signal'|'signal-failed',
// statusCode?, pid?, error?}. pid-файл удаляется во всех ветках (best-effort).
function stopServer(root) {
  const srv = serverInfo(root);
  const url = findServerUrl(root);
  const m = url ? url.match(/https?:\/\/([^:/]+):(\d+)/) : null;
  const unlinkPid = () => {
    try { fs.unlinkSync(pidFileOf(root)); } catch (_) { /* уже нет */ }
  };
  const killByPid = () =>
    new Promise((resolve) => {
      try {
        process.kill(srv.pid, 'SIGTERM');
        unlinkPid();
        resolve({ mode: 'signal', pid: srv.pid });
      } catch (err) {
        unlinkPid();
        resolve({ mode: 'signal-failed', pid: srv.pid, error: err && err.message ? err.message : String(err) });
      }
    });

  if (!srv.alive && !m) {
    unlinkPid();
    return Promise.resolve({ mode: 'none' });
  }
  if (!m) return killByPid(); // pid есть, URL нет — сразу фоллбэк

  return new Promise((resolve) => {
    const req = http.request(
      { host: m[1], port: Number(m[2]), path: '/shutdown', method: 'POST', timeout: 3000 },
      (res) => {
        // ответ получен — мягкая остановка принята сервером
        res.resume();
        unlinkPid();
        resolve({ mode: 'http', statusCode: res.statusCode, pid: srv.pid });
      }
    );
    req.on('error', () => resolve(killByPid())); // /shutdown не ответил — kill по pid
    req.on('timeout', () => {
      req.destroy();
      resolve(killByPid());
    });
    req.end();
  });
}

module.exports = { serverInfo, findServerUrl, startServer, stopServer };
