// Мини-эмулятор Google Apps Script: настоящий Code.gs работает на таблице в памяти.
// Нужен только для тестов: проверяем бэкенд и витрину без доступа к реальной таблице и боту.
const vm = require('vm');
const fs = require('fs');
const crypto = require('crypto');

function normCell(v) {
  if (typeof v === 'string' && v.charAt(0) === "'") return v.slice(1); // апостроф = «это текст»
  return v === undefined || v === null ? '' : v;
}

class Range {
  constructor(sheet, r, c, nr, nc) { this.s = sheet; this.r = r; this.c = c; this.nr = nr; this.nc = nc; }
  getValues() {
    this.s._op('read');
    this.s._io('read', this.nr * this.nc);
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = [];
      for (let j = 0; j < this.nc; j++) {
        const src = this.s.rows[this.r - 1 + i];
        const v = src ? src[this.c - 1 + j] : '';
        row.push(v === undefined ? '' : v);
      }
      out.push(row);
    }
    return out;
  }
  setValues(values) {
    this.s._op('write');
    this.s._io('write', values.length * ((values[0] || []).length));
    values.forEach((row, i) => row.forEach((v, j) => this.s._set(this.r + i, this.c + j, v)));
    return this;
  }
  setValue(v) { this.s._op('write'); this.s._io('write', 1); this.s._set(this.r, this.c, v); return this; }
  getFormula() { return ''; }
  getFormulas() { const out = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) row.push(''); out.push(row); } return out; }
  clearContent() { this.s._op('write'); for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) { const row = this.s.rows[this.r - 1 + i]; if (row && this.c - 1 + j < row.length) row[this.c - 1 + j] = ''; } return this; }
  setFontWeight() { return this; }
  setNumberFormat() { return this; }
}

class Sheet {
  constructor(name, rows, ops, trace, io) { this.name = name; this.rows = rows || []; this.ops = ops || null; this.trace = trace || null; this.io = io || null; }
  // io — счётчик обращений КОДА к листам (getLastRow/getLastColumn/getValues и число прочитанных ячеек): по нему тесты считают «обращения к таблице» на запрос
  _io(kind, cells) { if (!this.io) return; const b = this.io.byName[this.name] || (this.io.byName[this.name] = { reads: 0, cells: 0, writes: 0, lastRow: 0, lastCol: 0 }); if (kind === 'read') { this.io.reads++; this.io.cells += cells; b.reads++; b.cells += cells; } else if (kind === 'write') { this.io.writes++; b.writes++; } else if (kind === 'lastRow') { this.io.lastRow++; b.lastRow++; } else if (kind === 'lastCol') { this.io.lastCol++; b.lastCol++; } }
  // trace — общий журнал (lockLog): записи листа попадают в него как { kind: 'sheet', op, sheet }, чтобы видеть порядок «блокировка → запись»
  _op(kind) { if (this.ops) this.ops[kind] = (this.ops[kind] || 0) + 1; if (this.trace && kind !== 'read') this.trace.push({ kind: 'sheet', op: kind, sheet: this.name }); }
  // Размер листа как в настоящих Таблицах: maxC/maxR (по умолчанию — «достаточно», без предела). Запись за пределы бросает ошибку.
  getName() { return this.name; }
  getMaxColumns() { return this.maxC === undefined ? Infinity : this.maxC; }
  getMaxRows() { return this.maxR === undefined ? Infinity : this.maxR; }
  insertColumnsAfter(pos, n) { this._op('write'); if (this.maxC !== undefined) this.maxC = Math.max(this.maxC, pos + n); }
  insertRowsAfter(pos, n) { this._op('write'); if (this.maxR !== undefined) this.maxR = Math.max(this.maxR, pos + n); }
  // «Тесный» лист: ровно по ширине заголовков и по числу заполненных строк
  tighten() { this.maxC = this._lc(); this.maxR = Math.max(1, this._lr()); return this; }
  _set(r, c, v) {
    if (this.maxC !== undefined && c > this.maxC) throw new Error('Exception: The coordinates of the range are outside the dimensions of the sheet (column ' + c + ' > ' + this.maxC + ')');
    if (this.maxR !== undefined && r > this.maxR) throw new Error('Exception: The coordinates of the range are outside the dimensions of the sheet (row ' + r + ' > ' + this.maxR + ')');
    while (this.rows.length < r) this.rows.push([]);
    const row = this.rows[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = normCell(v);
    const width = this._lc();
    this.rows.forEach(x => { while (x.length < width) x.push(''); });
  }
  _lr() {
    for (let i = this.rows.length; i > 0; i--) if (this.rows[i - 1].some(v => v !== '')) return i;
    return 0;
  }
  _lc() { return this.rows.reduce((m, r) => Math.max(m, r.length), 0); }
  getLastRow() { this._io('lastRow'); return this._lr(); }
  getLastColumn() { this._io('lastCol'); return this._lc(); }
  getDataRange() { return new Range(this, 1, 1, Math.max(1, this._lr()), Math.max(1, this._lc())); }
  getRange(r, c, nr, nc) {
    if (typeof r === 'string') return new Range(this, 1, 1, 0, 0);
    return new Range(this, r, c, nr === undefined ? 1 : nr, nc === undefined ? 1 : nc);
  }
  appendRow(row) {
    this._op('append');
    this._io('write', row.length);
    const at = this._lr() + 1;
    if (this.maxR !== undefined && at > this.maxR) this.maxR = at; // appendRow сам добавляет строку, как в Таблицах
    row.forEach((v, j) => this._set(at, j + 1, v));
    return this;
  }
  setFrozenRows() {}
  hideSheet() { this.hidden = true; return this; }
  hideColumns() {}
  clearContents() { this.rows = []; }
  deleteRows(start, n) { this._op('write'); this.rows.splice(start - 1, n); }
  deleteRow(at) { this._op('write'); this.rows.splice(at - 1, 1); }
}

function formatDate(date, tz, fmt) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: tz === 'Europe/Kiev' ? 'Europe/Kyiv' : tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .formatToParts(date).forEach(x => { p[x.type] = x.value; });
  if (p.hour === '24') p.hour = '00';
  return fmt.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second);
}

function createGas(codePath, seed) {
  // ops — счётчик «медленных» операций Apps Script (обращения к таблице, свойствам, кэшу, Telegram): по нему tests/perf_admin.js
  // показывает, сколько таких обращений делает один запрос. Времени стенд не имитирует.
  const ops = {};
  const op = (kind, n) => { ops[kind] = (ops[kind] || 0) + (n || 1); };
  const lockLog = [];
  // io — обращения кода к листам (без внутренних вызовов стенда): getSheetByName, getLastRow, getLastColumn, getValues и число ячеек
  const io = { sheetByName: 0, lastRow: 0, lastCol: 0, reads: 0, cells: 0, writes: 0, byName: {} };
  const sheets = {};
  Object.keys(seed.sheets).forEach(name => { sheets[name] = new Sheet(name, seed.sheets[name].map(r => r.slice()), ops, lockLog, io); });
  const props = Object.assign({}, seed.props);
  const cache = {};
  // Строгий режим CacheService (по умолчанию выключен, чтобы не менять старые тесты): сроки хранения считаются по часам стенда (advance),
  // потолок срока 6 часов, значение не больше 100 КБ. Включается g.setCacheStrict(true).
  const cacheExp = {};
  let cacheStrict = false;
  const nowMs = () => Date.now() + (sandbox.__shift || 0);
  const alive = k => { if (!cacheStrict) return k in cache; if (k in cache && cacheExp[k] !== undefined && cacheExp[k] <= nowMs()) { delete cache[k]; delete cacheExp[k]; } return k in cache; };
  const putOne = (k, v, ttl) => {
    if (cacheStrict) {
      if (String(v).length > 100000) throw new Error('Exception: Argument too large: value');
      cacheExp[k] = nowMs() + Math.min(ttl || 600, 21600) * 1000;
    }
    cache[k] = String(v);
  };
  const sent = []; // всё, что бэкенд отправил в Telegram
  const triggers = [];
  let msgId = 100;
  let failTelegram = false;
  // Выпуск 9Б: «блокировка занята N мс» (script/doc), журнал обращений к блокировкам, не-Telegram запросы (Worker), Drive.
  // Стенд НЕ воспроизводит настоящую конкуренцию Google: busy — условное время, которое запрос ждал бы; реального ожидания нет.
  const lockCfg = { script: 0, doc: 0, user: 0, docNull: false, userNull: false }; // docNull: LockService.getDocumentLock() возвращает null (так бывает в веб-приложении)
  const lockWaited = { script: 0, doc: 0, user: 0 };
  const fetched = []; // запросы не к Telegram: { url, method, headers, payload }
  const fetchCfg = { fail: false, code: 200 };
  // Счётчик UrlFetch по адресатам (выпуск Б4, п.7): requests — все запросы, trips — «поездки в сеть» (fetchAll считается одной), batches — число fetchAll
  const urlStats = { telegram: 0, worker: 0, np: 0, batches: 0, trips: 0 };
  const drive = { folders: [], files: [], seq: 0 };
  function newFile(name, folder, src) {
    drive.clock = (drive.clock || Date.now()) + 60000; // каждая следующая копия «создана» на минуту позже
    return { id: 'FILE-' + (++drive.seq), name, folder, trashed: false, created: new Date(drive.clock), src,
      getName() { return this.name; }, getId() { return this.id; }, getUrl() { return 'https://docs.google.com/spreadsheets/d/' + this.id + '/edit'; }, getDateCreated() { return this.created; }, setTrashed(v) { this.trashed = !!v; return this; } };
  }
  const held = { script: 0, doc: 0, user: 0 }; // сколько блокировок сейчас удерживается (для проверки «не внутри блокировки»)
  function mkLock(kind) {
    const rec = (opn, ms, okk) => { lockLog.push({ kind, op: opn, ms, ok: okk }); if (okk) held[kind]++; if (okk && lockCfg[kind] > 0 && lockCfg[kind] !== Infinity) lockWaited[kind] += lockCfg[kind]; return okk; };
    return {
      waitLock(ms) { if (kind === 'script') op('lock'); if (!rec('wait', ms, lockCfg[kind] <= ms)) throw new Error('Lock timeout: waitLock'); },
      tryLock(ms) { if (kind === 'script') op('lock'); return rec('try', ms, lockCfg[kind] <= ms); },
      releaseLock() { lockLog.push({ kind, op: 'release' }); held[kind] = Math.max(0, held[kind] - 1); }
    };
  }

  let sheetTz = 'Europe/Kiev'; // часовой пояс таблицы; меняется g.setSheetTz('Europe/Berlin')
  const ss = {
    getSheetByName: n => { io.sheetByName++; return sheets[n] || null; },
    insertSheet: n => { sheets[n] = new Sheet(n, [], ops, lockLog, io); return sheets[n]; },
    getSpreadsheetTimeZone: () => sheetTz,
    getId: () => 'SS-ID-1',
    getName: () => 'PAMIR — Товари',
    getUrl: () => 'https://docs.google.com/spreadsheets/d/SS-ID-1/edit',
    getSheets: () => Object.keys(sheets).map(k => sheets[k]),
    // «Создать копию»: стенд запоминает имя и снимок всех листов на момент копии
    copy: name => { copies.push({ name, sheets: JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(sheets).map(k => [k, sheets[k].rows])))) }); return {}; }
  };
  const copies = [];
  // prompt: ui.promptAnswer = { button: 'OK'|'CANCEL', text } — что «ввёл» владелец; ui.prompts — что ему показали
  const ui = { alerts: [], prompts: [], promptAnswer: { button: 'OK', text: '' }, answer: 'YES', ButtonSet: { YES_NO: 'YES_NO', OK_CANCEL: 'OK_CANCEL' }, Button: { YES: 'YES', NO: 'NO', OK: 'OK', CANCEL: 'CANCEL' },
    prompt(title, text) { ui.prompts.push(title + ' | ' + text); const a = ui.promptAnswer; return { getSelectedButton: () => a.button, getResponseText: () => a.text }; },
    alert(...a) { ui.alerts.push(a.join(' | ')); return ui.answer; },
    createMenu: () => { const m = { items: [], addItem: (t, fn) => { m.items.push([t, fn]); return m; }, addSeparator: () => m, addSubMenu: sub => { m.items.push(['>', sub]); return m; }, addToUi() { ui.menu = m; } }; return m; } };
  const sandbox = {
    console: { log() {}, warn(...a) { sandbox.__warns.push(a.join(' ')); }, error(...a) { sandbox.__errors.push(a.join(' ')); } },
    __errors: [], __warns: [],
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush() { op('flush'); }, getUi: () => ui,
      openById: id => { // открыть копию, сделанную makeCopy: лист за листом по снимку на момент копии
        const f = drive.files.find(x => x.id === id);
        if (!f || !f.snapshot || drive.failOpen) throw new Error('Exception: Unexpected error while getting the method or property openById');
        const sh = {}; Object.keys(f.snapshot).forEach(n => { sh[n] = new Sheet(n, f.snapshot[n].map(r => r.slice())); });
        return { getId: () => id, getName: () => f.name, getUrl: () => f.getUrl(), getSheets: () => Object.keys(sh).map(k => sh[k]), getSheetByName: n => sh[n] || null };
      } },
    CacheService: { getScriptCache: () => ({
      get: k => { op('cache'); return alive(k) ? cache[k] : null; },
      put: (k, v, ttl) => { op('cache'); putOne(k, v, ttl); },
      putAll: (o, ttl) => { op('cache'); Object.keys(o).forEach(k => { putOne(k, o[k], ttl); }); },
      getAll: keys => { op('cache'); const o = {}; keys.forEach(k => { if (alive(k)) o[k] = cache[k]; }); return o; },
      remove: k => { op('cache'); delete cache[k]; delete cacheExp[k]; },
      removeAll: keys => { op('cache'); keys.forEach(k => { delete cache[k]; delete cacheExp[k]; }); }
    }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => { op('prop'); return k in props ? props[k] : null; },
      getProperties: () => { op('prop'); return Object.assign({}, props); },
      setProperty: (k, v) => { op('prop'); props[k] = String(v); },
      deleteProperty: k => { op('prop'); delete props[k]; }
    }) },
    LockService: { getScriptLock: () => mkLock('script'), getDocumentLock: () => (lockCfg.docNull ? null : mkLock('doc')), getUserLock: () => (lockCfg.userNull ? null : mkLock('user')) },
    Utilities: {
      newBlob: (data) => ({ getBytes: () => (typeof data === 'string' ? Array.from(Buffer.from(data, 'utf8')) : data) }),
      computeHmacSha256Signature: (value, key) => {
        const h = crypto.createHmac('sha256', Buffer.from(key.map(b => b & 255)));
        h.update(Buffer.from(value.map(b => b & 255)));
        return Array.from(h.digest()).map(b => (b > 127 ? b - 256 : b));
      },
      formatDate,
      sleep() {},
      base64Decode: s => Array.from(Buffer.from(s, 'base64')),
      getUuid: () => crypto.randomUUID()
    },
    UrlFetchApp: { fetchAll: reqs => { op('tgBatch'); urlStats.batches++; urlStats.trips++; return reqs.map(r => sandbox.UrlFetchApp.fetch(r.url, r, true)); }, fetch: (url, opts, batched) => {
      urlStats[/api\.telegram\.org/.test(url) ? 'telegram' : /novaposhta/.test(url) ? 'np' : 'worker']++;
      if (!batched) urlStats.trips++;
      if (!/api.telegram.org|novaposhta/.test(url)) { // Worker и прочее: запоминаем, Telegram не трогаем
        fetched.push({ lockHeld: held.script + held.doc, followRedirects: opts && opts.followRedirects, url, method: opts && opts.method, headers: (opts && opts.headers) || {}, payload: opts && opts.payload });
        if (fetchCfg.fail) throw new Error('fetch failed: ' + url + ' ' + JSON.stringify((opts && opts.headers) || {}));
        return { getResponseCode: () => fetchCfg.code, getContentText: () => '' };
      }
      if (!batched) op('tg'); // отдельный вызов Telegram; вызовы из fetchAll идут параллельно и считаются одной пачкой
      const method = url.split('/').pop().split('?')[0];
      const payload = opts && opts.payload ? JSON.parse(opts.payload) : {};
      sent.push({ method, payload, lockHeld: held.script + held.doc });
      // failTelegram: true — любой вызов падает; функция (method, payload) → свой ответ Telegram или null (обычный успех)
      const custom = typeof failTelegram === 'function' ? failTelegram(method, payload) : null;
      const body = custom || (failTelegram && typeof failTelegram !== 'function' ? { ok: false, description: 'mock failure' } : { ok: true, result: { message_id: ++msgId, username: 'pamir_test_bot' } });
      if (body && body.__http) { const code = body.__http, text = body.__text === undefined ? '' : String(body.__text); return { getResponseCode: () => code, getContentText: () => text }; } // ответ НП с нестандартным HTTP-кодом
      return { getContentText: () => JSON.stringify(body) };
    } },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ text, setMimeType() { return this; } }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.map(t => ({ getHandlerFunction: () => t })),
      deleteTrigger: t => { const i = triggers.indexOf(t.getHandlerFunction()); if (i >= 0) triggers.splice(i, 1); },
      newTrigger: fn => { const b = { timeBased: () => b, everyMinutes: () => b, everyHours: () => b, everyDays: () => b, onWeekDay: () => b, atHour: () => b, create: () => { triggers.push(fn); } }; return b; },
      WeekDay: { SUNDAY: 'SUNDAY' }
    },
    DriveApp: {
      getFolderById: id => { const f = drive.folders.find(x => x.id === id); if (!f) throw new Error('Not found'); return f; },
      getFoldersByName: name => { const l = drive.folders.filter(x => x.name === name); let i = 0; return { hasNext: () => i < l.length, next: () => l[i++] }; },
      createFolder: name => { const f = { id: 'FOLDER-' + (++drive.seq), name, trashed: false, getId() { return this.id; }, isTrashed() { return this.trashed; },
        getFiles() { const l = drive.files.filter(x => x.folder === this && !x.trashed); let i = 0; return { hasNext: () => i < l.length, next: () => l[i++] }; } }; drive.folders.push(f); return f; },
      getFileById: id => ({ makeCopy: (name, folder) => {
        if (drive.failCopy) throw new Error('Exception: Service error: Drive');
        const f = newFile(name, folder, id);
        if (id === 'SS-ID-1') { // снимок листов на момент копии; drive.mutateCopy(snapshot) — испортить копию (тест «проверка не сошлась»)
          f.snapshot = JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(sheets).map(k => [k, sheets[k].rows]))));
          if (typeof drive.mutateCopy === 'function') drive.mutateCopy(f.snapshot);
        }
        drive.files.push(f); return f; } })
    }
  };
  vm.createContext(sandbox);
  sandbox.__shift = 0;
  vm.runInContext('(function () { var o = Date.now; Date.now = function () { return o() + __shift; }; })()', sandbox);
  vm.runInContext(fs.readFileSync(codePath, 'utf8'), sandbox, { filename: 'Code.gs' });
  // В Apps Script все файлы проекта живут в одном пространстве имён: подгружаем остальные .gs из той же папки.
  // seed.skipFiles — какие файлы не брать; seed.extraCode — код, который подставляется вместо них (например тестовые оптовые цены).
  const dir = require('path').dirname(codePath);
  fs.readdirSync(dir).filter(n => n.endsWith('.gs') && n !== require('path').basename(codePath) && !(seed.skipFiles || []).includes(n)).sort()
    .forEach(n => vm.runInContext(fs.readFileSync(require('path').join(dir, n), 'utf8'), sandbox, { filename: n }));
  (seed.extraCode || []).forEach((code, i) => vm.runInContext(code, sandbox, { filename: 'extra' + i + '.gs' }));

  function resetMemo() { vm.runInContext('settingsMemo_ = null; if (typeof adminsMemo_ !== "undefined") { adminsMemo_ = null; actor_ = null; } if (typeof propsMemo_ !== "undefined") { propsMemo_ = null; logBuffer_ = null; perf_ = null; pointsMemo_ = null; } if (typeof whMapMemo_ !== "undefined") { whMapMemo_ = null; }', sandbox); } // у каждого запроса Apps Script свой запуск

  return {
    sandbox, sheets, props, cache, sent, triggers, ops, io, urlStats, copies, ui, lockLog, lockWaited, fetched, drive, newFile,
    setLockBusy(scriptMs, docMs) { lockCfg.script = scriptMs || 0; lockCfg.doc = docMs || 0; },
    setDocLockNull(v) { lockCfg.docNull = !!v; },
    setUserLockBusy(ms) { lockCfg.user = ms || 0; },
    setSheetTz(tz) { sheetTz = tz || 'Europe/Kiev'; },
    setUserLockNull(v) { lockCfg.userNull = !!v; },
    /** Сдвиг часов внутри Code.gs (Date.now) вперёд на ms: «прошла минута». */
    advance(ms) { sandbox.__shift = (sandbox.__shift || 0) + ms; },
    setFetch(fail, code) { fetchCfg.fail = !!fail; fetchCfg.code = code || 200; },
    resetOps() { Object.keys(ops).forEach(k => { delete ops[k]; }); Object.keys(urlStats).forEach(k => { urlStats[k] = 0; }); },
    /** Обнулить счётчик обращений к листам (g.io). */
    resetIo() { io.sheetByName = io.lastRow = io.lastCol = io.reads = io.cells = io.writes = 0; io.byName = {}; },
    setTelegramFail(v) { failTelegram = v; },
    clearCache() { Object.keys(cache).forEach(k => { delete cache[k]; delete cacheExp[k]; }); },
    setCacheStrict(v) { cacheStrict = !!v; },
    get(query) { resetMemo(); return JSON.parse(sandbox.doGet({ parameter: query }).text); },
    post(body, parameter) {
      resetMemo();
      const out = sandbox.doPost({ parameter: parameter || {}, postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } });
      try { return JSON.parse(out.text); } catch (e) { return out.text; }
    },
    call(fn, ...args) { resetMemo(); return sandbox[fn](...args); },
    /** Подписанный initData — как его выдаёт Telegram. */
    initData(user, ageSec) {
      const params = {
        auth_date: String(Math.floor(Date.now() / 1000) - (ageSec || 0)),
        query_id: 'AAE' + crypto.randomBytes(6).toString('hex'),
        user: JSON.stringify(user)
      };
      const check = Object.keys(params).sort().map(k => k + '=' + params[k]).join('\n');
      const secret = crypto.createHmac('sha256', 'WebAppData').update(props.BOT_TOKEN).digest();
      params.hash = crypto.createHmac('sha256', secret).update(check).digest('hex');
      return Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
    }
  };
}

/** Тестовая таблица: 40 товаров, служебные колонки, несколько старых заказов. */
function seed() {
  const head = ['ID', 'Категорія (UA)', 'Категория (RU)', 'Назва (UA)', 'Название (RU)', 'Тип', 'Фасування', 'Вага упаковки, кг',
    'Ціна за 100 г', 'Ціна за 1 кг', 'Ціна за упаковку/шт', 'Наявність', 'Фото (посилання)', 'Опис (UA)', 'Описание (RU)', 'Опт: ціна', 'Опт: мін. обсяг',
    'Ціна конкурента', 'Примітка', 'Закупка', 'Маржа', 'Націнка', 'Джерело', 'Бейдж', 'Стара ціна', 'Залишок', 'Акція до'];
  const rows = [head];
  function add(id, catUa, catRu, ua, ru, type, packs, kg, unit, stock, extra) {
    const e = extra || {};
    rows.push([id, catUa, catRu, ua, ru, type, packs, '', kg ? kg / 10 : '', kg || '', unit || '', stock, e.img || '', e.dUa || '', e.dRu || '', e.wh || '', e.wm || '',
      999, 'СЕКРЕТ-примітка', 111, 222, '33%', 'do-smaku', e.badge || '', e.old || '', e.qty === undefined ? '' : e.qty, e.end || '']);
  }
  const W = '100 г / 250 г / 500 г / 1 кг';
  add('DRY-039', 'Сухофрукти', 'Сухофрукты', 'Курага натуральна Бобої без кісточок', 'Курага натуральная Бобои без косточек', 'вагова', '250 г / 500 г / 1 кг', 380, '', 'є',
    { dUa: 'Курага з нашого саду в Ісфарі. Сушена на сонці, без сірки.', dRu: 'Курага из нашего сада в Исфаре. Сушёная на солнце, без серы.', wh: 320, wm: 'від 5 кг', badge: 'хіт' });
  add('DRY-001', 'Сухофрукти', 'Сухофрукты', 'Чорнослив без кісточки', 'Чернослив без косточки', 'вагова', W, 260, '', 'є', { old: 310, end: '31.12.2099' });
  add('DRY-002', 'Сухофрукти', 'Сухофрукты', 'Фініки Меджул', 'Финики Меджул', 'вагова', W, 620, '', 'є', { badge: 'новинка' });
  add('DRY-003', 'Сухофрукти', 'Сухофрукты', 'Інжир сушений', 'Инжир сушёный', 'вагова', W, 540, '', 'є', { qty: 0.6 });
  add('DRY-004', 'Сухофрукти', 'Сухофрукты', 'Родзинки золоті', 'Изюм золотой', 'вагова', W, 240, '', 'є', { old: 300, end: '01.01.2020' });
  add('DRY-005', 'Сухофрукти', 'Сухофрукты', 'Манго сушене', 'Манго сушёное', 'вагова', W, 480, '', 'немає');
  add('DRY-006', 'Сухофрукти', 'Сухофрукты', 'Журавлина в’ялена', 'Клюква вяленая', 'вагова', W, 420, '', 'є', { badge: 'новинка' });
  add('DRY-030', 'Сухофрукти', 'Сухофрукты', 'Абрикос сушений з кісточкою', 'Абрикос сушёный с косточкой', 'вагова', W, '', '', 'є');
  add('NUT-001', 'Горіхи', 'Орехи', 'Мигдаль смажений', 'Миндаль жареный', 'вагова', W, 560, '', 'є', { badge: 'хіт' });
  add('NUT-002', 'Горіхи', 'Орехи', 'Кеш’ю смажений', 'Кешью жареный', 'вагова', W, 640, '', 'є');
  add('NUT-003', 'Горіхи', 'Орехи', 'Фісташки солоні', 'Фисташки солёные', 'вагова', W, 780, '', 'є', { old: 860 });
  add('NUT-004', 'Горіхи', 'Орехи', 'Волоський горіх, половинки', 'Грецкий орех, половинки', 'вагова', W, 420, '', 'є');
  add('NUT-005', 'Горіхи', 'Орехи', 'Фундук смажений', 'Фундук жареный', 'вагова', W, 520, '', 'є');
  add('NUT-006', 'Горіхи', 'Орехи', 'Бразильський горіх', 'Бразильский орех', 'вагова', W, 1420, '', 'є');
  add('NUT-007', 'Горіхи', 'Орехи', 'Арахіс бланшований 500 г', 'Арахис бланшированный 500 г', 'упаковка', '500 г', '', 85, 'є');
  add('NUT-008', 'Горіхи', 'Орехи', 'Пекан', 'Пекан', 'вагова', W, 1100, '', 'немає');
  add('NUT-009', 'Горіхи', 'Орехи', 'Кедровий горіх', 'Кедровый орех', 'вагова', '100 г / 250 г', 2400, '', 'є');
  add('NUT-010', 'Горіхи', 'Орехи', 'Макадамія в шкаралупі', 'Макадамия в скорлупе', 'вагова', W, 690, '', 'є');
  add('SWT-001', 'Східні солодощі', 'Восточные сладости', 'Пахлава горіхова', 'Пахлава ореховая', 'вагова', '250 г / 500 г / 1 кг', 450, '', 'є');
  add('SWT-002', 'Східні солодощі', 'Восточные сладости', 'Рахат-лукум з трояндою', 'Рахат-лукум с розой', 'вагова', '250 г / 500 г', 320, '', 'є');
  add('SWT-003', 'Східні солодощі', 'Восточные сладости', 'Халва соняшникова', 'Халва подсолнечная', 'вагова', '250 г / 500 г', 210, '', 'є');
  add('SWT-004', 'Східні солодощі', 'Восточные сладости', 'Чурчхела з волоським горіхом', 'Чурчхела с грецким орехом', 'шт', '', '', 65, 'є', { qty: 3 });
  add('SWT-005', 'Східні солодощі', 'Восточные сладости', 'Нуга з фісташкою', 'Нуга с фисташкой', 'вагова', '250 г / 500 г', 520, '', 'є');
  add('SWT-006', 'Східні солодощі', 'Восточные сладости', 'Козинаки кунжутні', 'Козинаки кунжутные', 'упаковка', '200 г', '', 70, 'є');
  add('CND-001', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'Цукерка «Фінік з мигдалем»', 'Конфета «Финик с миндалём»', 'шт', '', '', 12, 'є');
  add('CND-002', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'Курага в шоколаді', 'Курага в шоколаде', 'вагова', '250 г / 500 г', 480, '', 'є');
  add('CND-003', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'Чорнослив з горіхом у шоколаді', 'Чернослив с орехом в шоколаде', 'вагова', '250 г / 500 г', 460, '', 'є');
  add('CND-004', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'Набір «Східний подарунок» 600 г', 'Набор «Восточный подарок» 600 г', 'упаковка', '600 г', '', 390, 'є', { badge: 'набір', old: 450 });
  add('CND-005', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'Набір «До чаю» 400 г', 'Набор «К чаю» 400 г', 'упаковка', '400 г', '', 260, 'є', { badge: 'набір' });
  add('SPC-001', 'Спеції', 'Специи', 'Зіра ціла', 'Зира целая', 'вагова', '100 г / 250 г', 1255, '', 'є');
  add('SPC-002', 'Спеції', 'Специи', 'Паприка копчена', 'Паприка копчёная', 'вагова', '100 г / 250 г', 480, '', 'є');
  add('SPC-003', 'Спеції', 'Специи', 'Куркума мелена', 'Куркума молотая', 'вагова', '100 г / 250 г', 360, '', 'є');
  add('SPC-004', 'Спеції', 'Специи', 'Суміш для плову', 'Смесь для плова', 'упаковка', '50 г', '', 45, 'є');
  add('SPC-005', 'Спеції', 'Специи', 'Сумах', 'Сумах', 'вагова', '100 г / 250 г', 520, '', 'є');
  add('TEA-001', 'Чай', 'Чай', 'Чай чорний з чебрецем', 'Чай чёрный с чабрецом', 'вагова', '100 г / 250 г', 640, '', 'є');
  add('TEA-002', 'Чай', 'Чай', 'Чай зелений з жасмином', 'Чай зелёный с жасмином', 'вагова', '100 г / 250 г', 720, '', 'є');
  add('TEA-003', 'Чай', 'Чай', 'Каркаде', 'Каркаде', 'вагова', '100 г / 250 г', 380, '', 'є');
  add('TEA-004', 'Чай', 'Чай', 'Іван-чай', 'Иван-чай', 'упаковка', '100 г', '', 120, 'є');
  add('HID-001', 'Чай', 'Чай', 'Прихований товар', 'Скрытый товар', 'упаковка', '100 г', '', 10, 'є');
  rows[rows.length - 1][head.length] = 'так';
  rows[0].push('Приховати з вітрини');
  rows.forEach(r => { while (r.length < rows[0].length) r.push(''); });

  const cats = [['Код', 'Категорія (UA)', 'Категория (RU)', 'Іконка (Lucide)', 'Порядок у боті'],
    ['DRY', 'Сухофрукти', 'Сухофрукты', 'cherry', 1], ['NUT', 'Горіхи', 'Орехи', 'nut', 2],
    ['SWT', 'Східні солодощі', 'Восточные сладости', 'candy', 3], ['CND', 'Цукерки з сухофруктів', 'Конфеты из сухофруктов', 'candy', 4],
    ['SPC', 'Спеції', 'Специи', 'flame', 5], ['TEA', 'Чай', 'Чай', 'leaf', 6]];

  const ordHead = ['№', 'Дата/час', 'Статус', 'Telegram user id', '@username', "Ім'я", 'Телефон', 'Доставка', 'Місто', 'Відділення НП',
    'Оплата', 'Коментар', 'Товари', 'Сума, ₴', 'Мова', 'Джерело', 'Службове'];
  const orders = [ordHead];
  const day = 24 * 3600 * 1000;
  function ord(n, daysAgo, status, uid, items, total, source) {
    orders.push(['P-' + String(n).padStart(4, '0'), new Date(Date.now() - daysAgo * day), status, String(uid), '@user' + uid, 'Клієнт ' + uid, '+380501112233',
      'самовивіз', '', '', 'при отриманні', '', items.map(i => i[3]).join('; '), total, 'ua', source || 'miniapp',
      JSON.stringify({ i: items.map(i => [i[0], i[1], i[2]]) })]);
  }
  ord(1, 20, 'виконано', 501, [['DRY-039', 500, 1, 'Курага натуральна Бобої без кісточок 500 г × 1 = 190 ₴'], ['NUT-001', 250, 1, 'Мигдаль смажений 250 г × 1 = 140 ₴']], 330);
  ord(2, 15, 'виконано', 502, [['DRY-039', 1000, 1, 'Курага натуральна Бобої без кісточок 1 кг × 1 = 380 ₴'], ['NUT-001', 250, 2, 'Мигдаль смажений 250 г × 2 = 280 ₴']], 660);
  ord(3, 9, 'виконано', 501, [['DRY-039', 500, 2, 'Курага натуральна Бобої без кісточок 500 г × 2 = 380 ₴'], ['SWT-001', 250, 1, 'Пахлава горіхова 250 г × 1 = 113 ₴']], 493);
  ord(4, 6, 'підтверджено', 503, [['NUT-003', 250, 1, 'Фісташки солоні 250 г × 1 = 195 ₴'], ['DRY-039', 250, 1, 'Курага натуральна Бобої без кісточок 250 г × 1 = 95 ₴']], 290);
  ord(5, 3, 'скасовано', 504, [['TEA-001', 100, 5, 'Чай чорний з чебрецем 100 г × 5 = 320 ₴']], 320);
  ord(6, 2, 'виконано', 777, [['NUT-001', 500, 1, 'Мигдаль смажений 500 г × 1 = 280 ₴'], ['CND-001', 0, 4, 'Цукерка «Фінік з мигдалем» × 4 = 48 ₴']], 328);
  ord(7, 1, 'новий', 1, [['TEA-002', 100, 9, 'Чай зелений з жасмином 100 г × 9 = 648 ₴']], 648, 'miniapp test');

  return {
    sheets: { 'Товари': rows, 'Категорії': cats, 'Замовлення': orders },
    props: { BOT_TOKEN: '123456:TEST_TOKEN_for_local_mock_only', ADMIN_CHAT_IDS: '900', WEBAPP_URL: 'https://example.test/webapp/', USE_WEBHOOK: 'true', WEBHOOK_SECRET: 'whsec' }
  };
}

module.exports = { createGas, seed };
