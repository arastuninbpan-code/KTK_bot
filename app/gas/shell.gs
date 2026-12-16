
// =====================================================================================
// Оболочка Google Apps Script: доступ к таблице, Telegram, точки входа, таймеры, оформление таблицы.
// Всё, что выше, — общий код из app/lib (собирается автоматически, руками не править).
// =====================================================================================

// ---------- платформа ----------
const toB64url_ = (bytes) => Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, "");
Object.assign(platform, {
  sha256hex: (s) => Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map((b) => ((b + 256) % 256).toString(16).padStart(2, "0")).join(""),
  hmacB64url: (data, secret) => toB64url_(Utilities.computeHmacSha256Signature(data, secret)),
  b64urlEncode: (s) => toB64url_(Utilities.newBlob(s).getBytes()),
  b64urlDecode: (s) => Utilities.newBlob(Utilities.base64DecodeWebSafe(s + "===".slice((s.length + 3) % 4))).getDataAsString(),
  randomInt: (max) => parseInt(Utilities.getUuid().replace(/-/g, "").slice(0, 8), 16) % max,
  sleep: (ms) => Utilities.sleep(ms),
});

// ---------- свойства ----------
// Настройки читаем одним обращением за запуск (каждое отдельное чтение — около 50 мс). Меняющиеся значения (метки правок,
// версия данных) читаем напрямую, мимо этой копии.
let propsMemo_ = null;
function prop_(k) {
  if (!propsMemo_) propsMemo_ = PropertiesService.getScriptProperties().getProperties();
  const v = propsMemo_[k];
  return v === undefined ? null : v;
}

function secret_() {
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty("SESSION_SECRET");
  if (!s) { s = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, ""); p.setProperty("SESSION_SECRET", s); }
  return s;
}

// ---------- кэш листов ----------
// Чтение листа из таблицы — самое медленное место (около 0,4 с на лист). Часто нужные листы держим в кэше Google и
// сбрасываем при любой правке: скриптом (GasBook), на сайте (тоже через GasBook) и руками (onSheetChange).
const PLAN_KIND_ = {[TABS.staff]: "staff", [TABS.schedule]: "schedule"};
const CACHED_TABS_ = [TABS.schedule, TABS.staff, TABS.venues, TABS.chats, TABS.requests, TABS.activation, TABS.auth, TABS.off, TABS.meta, TABS.comments, TABS.avatars]; // каждый запрос расписания/входа читает и их: без кеша это лишние ~0,5 с на лист
const CACHE_TTL_ = 600; // запас: даже если сброс почему-то не сработал, через 10 минут данные обновятся
const CACHE_PART_ = 30000; // значение в кэше Google ограничено 100 КБ, режем на куски

function cacheRead_(tab) {
  const c = CacheService.getScriptCache();
  const token = c.get("T:" + tab);
  if (!token) return null;
  const n = Number(token.split(":")[0]);
  const keys = [];
  for (let i = 0; i < n; i++) keys.push("T:" + tab + ":" + token + ":" + i);
  const got = c.getAll(keys);
  let json = "";
  for (const k of keys) { if (got[k] == null) return null; json += got[k]; }
  try { return JSON.parse(json); } catch (e) { return null; }
}

function cacheWrite_(tab, rows) {
  const json = JSON.stringify(rows);
  if (json.length > 400000) return; // слишком большой лист в кеш не кладём (читается напрямую)
  const n = Math.max(1, Math.ceil(json.length / CACHE_PART_));
  const token = n + ":" + Utilities.getUuid().slice(0, 8);
  const parts = {};
  for (let i = 0; i < n; i++) parts["T:" + tab + ":" + token + ":" + i] = json.slice(i * CACHE_PART_, (i + 1) * CACHE_PART_);
  const c = CacheService.getScriptCache();
  c.putAll(parts, CACHE_TTL_);
  c.put("T:" + tab, token, CACHE_TTL_);
}

const cacheDrop_ = (tab) => CacheService.getScriptCache().remove("T:" + tab);
const dropAllCaches_ = () => CacheService.getScriptCache().removeAll(CACHED_TABS_.map((t) => "T:" + t));

// ---------- место под «шапку» сверху листа ----------
// Над таблицей на листах «Расписание», «Сотрудники», «Площадки» можно оставить пару своих строк (название, логотип, заметки).
// Система сама находит строку с названиями колонок и работает ниже неё: для всего остального кода она выглядит как строка 1.
const HEADER_TESTS_ = {
  [TABS.schedule]: (c) => c.some((x) => /^дата/i.test(x)) && c.some((x) => /начал|конец|оконч|событие|спектакль|мероприят/i.test(x)),
  [TABS.staff]: (c) => c.some((x) => /^(фио|сотрудник|имя)/i.test(x)) && c.some((x) => /телефон|номер/i.test(x)),
  [TABS.venues]: (c) => /^площадка\s*$/i.test(c[0] || "") && c.some((x) => /^цвет/i.test(x)),
};
const TOP_ROWS_DEFAULT_ = 2;
const FROZEN_COLS_ = {[TABS.staff]: 4, [TABS.venues]: 3}; // закреплённые колонки (ФИО…Логин; Площадка…Цвет), как в образце // сколько строк оставить сверху (свойство TOP_ROWS)

/** Сколько строк лежит над шапкой таблицы (0 — шапка в первой строке). Результат запоминается на 10 минут и проверяется перед использованием. */
function topOffset_(raw, tab) {
  const test = HEADER_TESTS_[tab];
  if (!test || raw.getLastRow() < 1) return 0;
  const lastCol = Math.max(raw.getLastColumn(), 1);
  const cache = CacheService.getScriptCache();
  const key = "TOP:" + tab;
  const cached = cache.get(key);
  if (cached !== null && Number(cached) < 20 && raw.getLastRow() > Number(cached)) {
    const row = raw.getRange(Number(cached) + 1, 1, 1, lastCol).getDisplayValues()[0].map((x) => String(x).trim());
    if (test(row)) return Number(cached);
  }
  const n = Math.min(raw.getLastRow(), 20);
  const block = raw.getRange(1, 1, n, lastCol).getDisplayValues();
  for (let i = 0; i < n; i++) if (test(block[i].map((x) => String(x).trim()))) { cache.put(key, String(i), 600); return i; }
  return 0;
}

/** Лист, у которого строка 1 — это шапка таблицы (на T строк ниже настоящего верха). Всё, что берёт номер строки, сдвигается на T. */
function topSheet_(raw, T) {
  const shift = (a1) => String(a1).replace(/([A-Z]+)(\d+)/g, (m, c, r) => c + (+r + T));
  const map = {
    getRange: (a, b, c, d) => (typeof a === "string" ? raw.getRange(shift(a)) : c === undefined ? raw.getRange(a + T, b) : d === undefined ? raw.getRange(a + T, b, c) : raw.getRange(a + T, b, c, d)),
    getLastRow: () => Math.max(0, raw.getLastRow() - T),
    getMaxRows: () => Math.max(1, raw.getMaxRows() - T),
    getDataRange: () => raw.getRange(1 + T, 1, Math.max(raw.getLastRow() - T, 1), Math.max(raw.getLastColumn(), 1)),
    insertRowBefore: (r) => raw.insertRowBefore(r + T),
    insertRowsBefore: (r, n) => raw.insertRowsBefore(r + T, n),
    insertRowsAfter: (r, n) => raw.insertRowsAfter(r + T, n),
    deleteRow: (r) => raw.deleteRow(r + T),
    deleteRows: (r, n) => raw.deleteRows(r + T, n),
    setRowHeight: (r, h) => raw.setRowHeight(r + T, h),
    autoResizeRows: (r, n) => raw.autoResizeRows(r + T, n),
    getRowGroup: (r, d) => raw.getRowGroup(r + T, d),
    getRowGroupDepth: (r) => raw.getRowGroupDepth(r + T),
    setFrozenRows: (n) => raw.setFrozenRows(n + T),
    clear: () => raw.getRange(1 + T, 1, Math.max(raw.getMaxRows() - T, 1), Math.max(raw.getMaxColumns(), 1)).clear(),
  };
  return new Proxy(raw, {get(target, prop) {
    if (prop === "top") return T;
    if (prop === "raw") return raw;
    if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(map, prop)) return map[prop];
    const v = raw[prop];
    return typeof v === "function" ? v.bind(raw) : v;
  }});
}

/** Лист по названию; для трёх главных листов — с учётом строк над шапкой. */
function tabSheet_(ss, name) {
  const raw = ss.getSheetByName(name);
  if (!raw || !HEADER_TESTS_[name]) return raw;
  const T = topOffset_(raw, name);
  return T > 0 ? topSheet_(raw, T) : raw;
}

// ---------- книга: тот же интерфейс, что у MemoryBook в тестах ----------
class GasBook {
  constructor() { this.memo = {}; this.opened = null; this.plans = {}; this.sheetMemo = {}; } // memo: лист читаем один раз за запрос
  get ss() { return this.opened || (this.opened = SpreadsheetApp.openById(prop_("SHEET_ID"))); } // таблицу открываем только когда без неё не обойтись
  sheet(tab) {
    if (this.sheetMemo[tab]) return this.sheetMemo[tab]; // строку шапки ищем один раз за запрос (это лишние чтения таблицы)
    const s = tabSheet_(this.ss, tab);
    if (!s) throw new Error("Нет листа «" + tab + "»");
    return (this.sheetMemo[tab] = s);
  }
  touch(tab) { this.memo = {}; this.plans = {}; cacheDrop_(tab); } // после любой записи в лист
  has(tab) {
    if (CACHED_TABS_.indexOf(tab) >= 0 && CacheService.getScriptCache().get("T:" + tab)) return true;
    return this.ss.getSheetByName(tab) !== null;
  }
  ensure(tab, header) {
    if (this.has(tab)) return;
    const s = this.ss.insertSheet(tab);
    if ([TABS.staff, TABS.schedule, TABS.venues, TABS.reports, TABS.archive].indexOf(tab) < 0) { try { s.hideSheet(); } catch (e) { /* служебный лист просто останется видимым */ } }
    if (header) s.getRange(1, 1, 1, header.length).setNumberFormat("@").setValues([header.map(String)]);
    this.touch(tab);
  }
  /** Одна ячейка текстом (остальные в строке, например галочки групп, не трогаем). */
  setCell(tab, row, col, value) {
    const at = physicalCol(this.plan(tab), col - 1);
    if (at < 0) return; // такой колонки в таблице нет
    this.grow_(this.sheet(tab), row);
    this.sheet(tab).getRange(row, at + 1).setNumberFormat("@").setValue(String(value));
    this.touch(tab);
  }
  /** Как читать колонки листа: людей и расписание находим по названиям в шапке, поэтому колонки можно двигать. */
  plan(tab) {
    if (!(tab in this.plans)) { this.get(tab); }
    return this.plans[tab] || null;
  }
  get(tab) {
    if (this.memo[tab]) return this.memo[tab];
    const cached = CACHED_TABS_.indexOf(tab) >= 0;
    let rows = cached ? cacheRead_(tab) : null;
    if (!rows) {
      const s = this.sheet(tab);
      rows = s.getLastRow() === 0 ? [] : s.getRange(1, 1, s.getLastRow(), Math.max(1, s.getLastColumn())).getDisplayValues();
      if (cached) cacheWrite_(tab, rows);
    }
    const kind = PLAN_KIND_[tab];
    const plan = kind && rows.length ? columnPlan(kind, rows[0]) : null;
    this.plans[tab] = plan;
    return (this.memo[tab] = virtualize(rows, plan));
  }
  /** Запись ниже последней строки листа: добавляем строки, иначе Google отказывает. */
  grow_(s, row) { if (row > s.getMaxRows()) s.insertRowsAfter(s.getMaxRows(), row - s.getMaxRows()); }
  set(tab, row, values) {
    const s = this.sheet(tab);
    this.grow_(s, row);
    const plan = this.plan(tab);
    let padded;
    if (plan && !plan.identity) { // значения идут в канонической последовательности, раскладываем по настоящим колонкам
      padded = Array(Math.max(s.getLastColumn(), plan.perm.length)).fill("");
      values.forEach((v, j) => { const at = physicalCol(plan, j); if (at >= 0) padded[at] = String(v); });
    } else if (tab === TABS.venues) {
      padded = values.map(String); // не трогаем таблицу занятости справа
    } else {
      const width = Math.max(values.length, s.getLastColumn());
      padded = values.map(String);
      while (padded.length < width) padded.push("");
    }
    const width = padded.length;
    s.getRange(row, 1, 1, width).setNumberFormat("@").setValues([padded]); // текстом: «04.10» не превращается в дату
    this.touch(tab);
  }
  append(tab, values) {
    const s = this.sheet(tab);
    let last = s.getLastRow();
    if (tab === TABS.venues && last > 0) { // справа от списка площадок лежит таблица занятости: «последняя строка» считается по названиям площадок
      const names = s.getRange(1, 1, last, 1).getDisplayValues();
      while (last > 1 && String(names[last - 1][0]).trim() === "") last--;
    }
    this.set(tab, last + 1, values);
  }
  insert(tab, beforeRow) {
    const s = this.sheet(tab);
    if (beforeRow > s.getMaxRows()) s.insertRowsAfter(s.getMaxRows(), 1);
    else s.insertRowBefore(beforeRow);
    this.touch(tab);
  }
  remove(tab, row) { this.sheet(tab).deleteRow(row); this.touch(tab); }
  clearRow(tab, row) { const s = this.sheet(tab); s.getRange(row, 1, 1, s.getMaxColumns()).clearContent(); this.touch(tab); }
  replaceColumnA(tab, values) {
    const s = this.sheet(tab);
    s.clear();
    if (values.length) s.getRange(1, 1, values.length, 1).setNumberFormat("@").setValues(values.map((v) => [String(v)]));
    this.touch(tab);
  }
}

/**
 * Владелец системы: его данные есть всегда, удалить, заблокировать или понизить его нельзя.
 * Берётся из свойств OWNER_PHONE (и OWNER_NAME). Если не заданы — первый «Админ» в таблице запоминается как владелец.
 * Логин запоминается отдельно, чтобы после случайного удаления строки он остался прежним.
 */
function owner_() {
  const p = PropertiesService.getScriptProperties();
  let phone = prop_("OWNER_PHONE");
  if (!phone) {
    const first = new Store(new GasBook(), {secret: secret_()}).users().find((u) => u.role === "admin" && !u.pending);
    if (!first) return null;
    p.setProperty("OWNER_PHONE", first.phone);
    p.setProperty("OWNER_NAME", first.name);
    if (first.login) p.setProperty("OWNER_LOGIN", first.login);
    propsMemo_ = null;
    phone = first.phone;
  }
  return {phone: normPhone(phone), name: prop_("OWNER_NAME") || "", login: prop_("OWNER_LOGIN") || "", pin: prop_("OWNER_PIN") || ""};
}

/** Запоминает логин владельца, как только он появился в таблице. */
function rememberOwnerLogin_(store) {
  const o = store.owner;
  if (!o) return;
  const me = store.users().find((u) => u.row && u.phone === o.phone);
  if (!me) return;
  const p = PropertiesService.getScriptProperties();
  if (!o.login && me.login) { p.setProperty("OWNER_LOGIN", me.login); propsMemo_ = null; }
  if (validPin(me.pin) && me.pin !== o.pin && store.findByPin(me.pin)) {
    p.setProperty("OWNER_PIN", me.pin);
    propsMemo_ = null;
  }
}

const store_ = () => new Store(new GasBook(), {secret: secret_(), owner: owner_()});

// ---------- Telegram ----------
let netMs_ = 0; // сколько миллисекунд ушло на обращения к Telegram/ВК за текущий запуск (для журнала скорости)
const fetchTimed_ = (url, opts) => { const t = Date.now(); try { return UrlFetchApp.fetch(url, opts); } finally { netMs_ += Date.now() - t; } };

function tgSend_(chatId, text, options) {
  const pieces = chunkText(text);
  pieces.forEach((piece, i) => {
    const body = {chat_id: chatId, text: piece, parse_mode: "HTML", link_preview_options: {is_disabled: true}};
    if (i === pieces.length - 1) {
      if (options === "contact") body.reply_markup = {keyboard: [[{text: "📱 Поделиться номером", request_contact: true}]], resize_keyboard: true, one_time_keyboard: true};
      else if (options === "remove") body.reply_markup = {remove_keyboard: true};
      else if (options && (options.button || options.copy)) {
        const rows = [];
        if (options.copy) rows.push([{text: options.copy.text, copy_text: {text: options.copy.value}}]); // кнопка «скопировать» одним нажатием
        if (options.button) rows.push([{text: options.button.text, url: options.button.url}]);
        body.reply_markup = {inline_keyboard: rows};
      }
      else if (options && options.menu) body.reply_markup = {keyboard: menuRows(options.menu).map((row) => row.map((text) => ({text}))), resize_keyboard: true, is_persistent: true}; // главное меню под полем ввода
    }
    const r = fetchTimed_("https://api.telegram.org/bot" + prop_("TELEGRAM_BOT_TOKEN") + "/sendMessage",
      {method: "post", contentType: "application/json", payload: JSON.stringify(body), muteHttpExceptions: true});
    const code = r.getResponseCode();
    if (code === 403) throw new Gone(); // бот заблокирован пользователем
    if (code >= 400) throw new Error("Telegram HTTP " + code + ": " + r.getContentText().slice(0, 200)); // без адреса: в нём токен
  });
}

// ---------- ВКонтакте ----------
const VK_V = "5.199";

function vkCall_(method, params) {
  const payload = Object.assign({access_token: prop_("VK_TOKEN"), v: VK_V}, params);
  Object.keys(payload).forEach((k) => { payload[k] = String(payload[k]); }); // всё строками: числа с плавающей точкой ВК отклоняет (random_id not int64)
  const r = fetchTimed_("https://api.vk.com/method/" + method, {method: "post", payload, muteHttpExceptions: true});
  let data = {};
  try { data = JSON.parse(r.getContentText()); } catch (e) { throw new Error("VK: непонятный ответ (HTTP " + r.getResponseCode() + ")"); }
  if (data.error) {
    if (VK_CANT_WRITE.indexOf(data.error.error_code) >= 0) throw new Gone(); // человек запретил сообщения от сообщества
    throw new Error("VK " + data.error.error_code + ": " + String(data.error.error_msg).slice(0, 160)); // без токена в тексте
  }
  return data.response;
}

/** Имя и фамилия человека из профиля ВК (для заявки на доступ). */
function vkName_(userId) {
  const r = vkCall_("users.get", {user_ids: userId});
  const u = (r && r[0]) || {};
  return [u.first_name, u.last_name].filter(Boolean).join(" ");
}

function vkSend_(peerId, text, options) {
  const pieces = chunkText(htmlToPlain(text));
  pieces.forEach((piece, i) => {
    const params = {user_id: peerId, random_id: Math.floor(Date.now() * 1000 + Math.random() * 1000), message: piece, dont_parse_links: 1};
    if (i === pieces.length - 1) { const kb = vkKeyboard(options); if (kb) params.keyboard = kb; }
    vkCall_("messages.send", params);
  });
}

/** Пост на стену группы от имени сообщества. */
function vkWallPost_(text) {
  vkCall_("wall.post", {owner_id: "-" + String(prop_("VK_GROUP_ID")).replace(/\D/g, ""), from_group: 1, message: text});
}

const SENDERS = {telegram: {name: "telegram", send: tgSend_}, vk: {name: "vk", send: vkSend_}};

/** Куда умеем публиковать афишу: стена группы ВК и/или Telegram-канал (если заданы свойства скрипта). */
/**
 * Собрание: уведомление ВСЕМ сотрудникам с доступом (в личные сообщения Telegram и ВК) и, если нужно, пост в группу ВК / канал.
 * Текст собрания (повестка / текст приложенного документа) уходит текстом.
 */
// ---------- аватарки из профилей ----------
const AVATAR_TTL_ = 7 * 24 * 3600e3; // обновляем раз в неделю

/** ВК: ссылка на фото 100×100 из профиля. */
function vkAvatar_(userId) {
  const r = vkCall_("users.get", {user_ids: userId, fields: "photo_100"});
  return (r && r[0] && r[0].photo_100) || "";
}

/** Telegram: маленькая (≈160 px) фотография профиля, кладём в таблицу картинкой внутри (ссылка Telegram содержит токен бота и наружу не отдаётся). */
function tgAvatar_(userId) {
  const base = "https://api.telegram.org/bot" + prop_("TELEGRAM_BOT_TOKEN");
  const get = (url) => JSON.parse(fetchTimed_(url, {muteHttpExceptions: true}).getContentText());
  const photos = get(base + "/getUserProfilePhotos?user_id=" + encodeURIComponent(userId) + "&limit=1");
  const sizes = photos.result && photos.result.photos && photos.result.photos[0];
  if (!sizes || !sizes.length) return "";
  const pick = sizes.find((s) => s.width >= 120) || sizes[sizes.length - 1];
  const file = get(base + "/getFile?file_id=" + encodeURIComponent(pick.file_id));
  if (!file.result || !file.result.file_path) return "";
  const blob = fetchTimed_("https://api.telegram.org/file/bot" + prop_("TELEGRAM_BOT_TOKEN") + "/" + file.result.file_path, {muteHttpExceptions: true}).getBlob();
  const data = "data:image/jpeg;base64," + Utilities.base64Encode(blob.getBytes());
  return data.length < 45000 ? data : ""; // в одну ячейку таблицы больше не влезает
}

/** После ответа боту: если у человека нет свежей аватарки — берём из его профиля (раз в неделю). Любая ошибка молча пропускается. */
function refreshAvatar_(channel, ev) {
  try {
    const st = store_();
    const chat = st.chats().find((c) => c.channel === channel && c.chatId === String(ev.chatId));
    if (!chat || Date.now() - st.avatarAge(chat.phone, channel) < AVATAR_TTL_) return;
    const photo = channel === "vk" ? vkAvatar_(ev.chatId) : tgAvatar_(ev.chatId);
    st.setAvatar(chat.phone, channel, photo || ""); // пустое значение тоже запоминаем (нет фото) — чтобы не спрашивать при каждом сообщении
    bumpRev_();
  } catch (err) { console.error("Аватарка: " + String(err && err.message ? err.message : err)); }
}

function announce_(a) {
  const st = store_();
  const appUrl = prop_("APP_URL") || "";
  const e = a.event;
  const text = msgMeeting(e, a.note || "");
  const btn = appButton(appUrl ? appUrl + "#event=" + encodeURIComponent(e.id || "") : "");
  const people = new Set(st.activeUsers().map((u) => u.phone));
  let sent = 0;
  if (a.dm !== false) st.chats().filter((c) => people.has(c.phone)).forEach((c) => { // личные сообщения — по галочке «Разослать сотрудникам»
    try { if (SENDERS[c.channel]) { SENDERS[c.channel].send(c.chatId, text, btn); sent++; } }
    catch (err) { if (err instanceof Gone) st.unbind(c.channel, c.chatId); else console.error(String(err && err.message ? err.message : err)); }
  });
  let posted = [];
  if (a.kind === "meeting" && a.publish) { try { posted = publishers_().post(meetingPostText(e, a.note || "")); } catch (err) { console.error(String(err && err.message ? err.message : err)); } }
  diag_("Собрание «" + e.title + "»: разослано " + sent + (posted.length ? "; " + posted.join(" ") : ""));
  return {sent, posted};
}

function publishers_() {
  const vk = Boolean(prop_("VK_TOKEN") && prop_("VK_GROUP_ID")), tgc = prop_("TG_CHANNEL");
  return {
    targets: () => [vk ? "ВКонтакте" : "", tgc ? "Telegram-канал" : ""].filter(Boolean),
    post: (text) => {
      const lines = [];
      if (vk) { try { vkWallPost_(text); lines.push("✅ ВКонтакте: опубликовано"); } catch (e) { lines.push("⚠️ ВКонтакте: " + String(e.message || e).slice(0, 200)); } }
      if (tgc) { try { tgSend_(tgc, esc(text)); lines.push("✅ Telegram-канал: опубликовано"); } catch (e) { lines.push("⚠️ Telegram-канал: " + (e instanceof Gone ? "бот не добавлен в канал администратором" : String(e.message || e).slice(0, 200))); } }
      return lines;
    },
  };
}

// ---------- цикл: сверка с таблицей, уведомления, напоминания ----------
const runCycle_ = () => { const st = store_(); rememberOwnerLogin_(st); return runCycle({store: st, senders: SENDERS, now: Date.now(), appUrl: prop_("APP_URL") || "", log: console}); };

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// «Версия данных»: приложение раз в несколько секунд спрашивает, не изменилось ли что-то (дёшево: таблицу при этом не читаем)
const getRev_ = () => PropertiesService.getScriptProperties().getProperty("DATA_REV") || "0";
const bumpRev_ = () => PropertiesService.getScriptProperties().setProperty("DATA_REV", String(Date.now()));
const SYNC_DELAY_MS = 8000; // сколько ждём тишины после правки таблицы, чтобы не рассылать недописанное

/** Таймер раз в минуту: страховка (если быстрая сверка не сработала) и проверка напоминаний раз в ~5 минут. */
function everyMinute() {
  const p = PropertiesService.getScriptProperties();
  const now = Date.now();
  const dirty = Number(p.getProperty("dirty") || 0);
  const last = Number(p.getProperty("last_cycle") || 0);
  const dueDirty = dirty && now - dirty >= 15000;
  autoStyle_(p);
  if (!p.getProperty("people_validation_v2")) {
    const sheet = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.schedule);
    if (sheet && applyPeopleValidation_(sheet)) p.setProperty("people_validation_v2", "1");
  }
  seedTestUsers_(p);
  const todayStr = todayIso(Date.now());
  if (p.getProperty("months_day") !== todayStr) { p.setProperty("months_day", todayStr); p.setProperty("regroup", "1"); } // новый день: месяц мог стать прошедшим, перекладываем вниз
  if (p.getProperty("occ_dirty")) { try { p.deleteProperty("occ_dirty"); fillVenueColors_(); renderOccupancy_(); } catch (err) { diag_("Занятость: ОШИБКА — " + String(err && err.message ? err.message : err)); } } // доделываем занятость, если правок было много подряд
  if (p.getProperty("regroup")) { p.deleteProperty("regroup"); try { tidyStaff_(); renderPeopleList_(); syncRoleColumns_(); ensureEventIds_(); tidySchedule_(); syncRestoreButtons_(); fillVenueColors_(); renderOccupancy_(); } catch (err) { diag_("Таблица: ОШИБКА — " + String(err && err.message ? err.message : err)); } }
  try { maintainDaily_(false); } catch (err) { diag_("Обслуживание: ОШИБКА — " + String(err && err.message ? err.message : err)); }
  if (!dueDirty && now - last < 4 * 60e3 + 30e3) return;
  withLock_(() => {
    if (dueDirty) p.deleteProperty("dirty");
    p.setProperty("last_cycle", String(now));
    runCycle_();
  });
}

/**
 * Срабатывает при любой правке таблицы руками. Отмечает «версия данных изменилась» (приложение подхватит за секунды),
 * ждёт ~5 секунд тишины и сразу рассылает уведомления, не дожидаясь минутного таймера.
 */
function onSheetChange(e) {
  if (e && e.range && handleRestoreClick_(e)) return;
  try { clearOrphanRows_(e); } catch (err) { diag_("Очистка строки: ОШИБКА — " + String(err && err.message ? err.message : err)); }
  dropAllCaches_(); // таблицу правили руками: кэшированные листы устарели
  const p = PropertiesService.getScriptProperties();
  p.setProperty("regroup", "1"); // шапки месяцев и сворачивание поправит ближайший минутный таймер
  const mark = String(Date.now());
  p.setProperty("dirty", mark);
  bumpRev_();
  Utilities.sleep(SYNC_DELAY_MS);
  if (p.getProperty("dirty") !== mark) return; // позже была ещё правка — сверку сделает она
  withLock_(() => {
    p.deleteProperty("dirty");
    p.setProperty("last_cycle", String(Date.now()));
    try { // правка в «Сотрудниках» (новая колонка-группа, новый человек): оформляем сразу, не дожидаясь таймера
      if (e && e.range && e.range.getSheet().getName() === TABS.staff) { tidyStaff_(); renderPeopleList_(); syncRoleColumns_(); p.deleteProperty("regroup"); }
      const nm0 = e && e.range ? e.range.getSheet().getName() : "";
      const headEdit = nm0 === TABS.schedule && e.range.getRow() === topOffset_(e.range.getSheet(), nm0) + 1;
      if (headEdit || (e && e.changeType === "REMOVE_COLUMN")) { syncRoleColumns_(); p.deleteProperty("regroup"); } // убрали или переименовали колонку-должность: то же в «Сотрудниках»
      if (headEdit) { try { styleSchedule_(tabSheet_(e.range.getSheet().getParent(), TABS.schedule)); dropAllCaches_(); } catch (err) { diag_("Оформление новой колонки: " + String(err && err.message ? err.message : err)); } } // новая колонка получает шапку, ширину и список сразу
      if (nm0 === TABS.schedule || nm0 === TABS.staff) applyPeopleValidation_(tabSheet_(e.range.getSheet().getParent(), TABS.schedule)); // добавили новую роль-колонку: сразу список
      syncRestoreButtons_();
      if (e && e.range) { const nm = e.range.getSheet().getName(); if (nm === TABS.venues) fillVenueColors_(); if (nm === TABS.schedule || nm === TABS.venues) renderOccupancy_(); } // занятость площадок обновляем сразу
    } catch (err) { diag_("Таблица: ОШИБКА — " + String(err && err.message ? err.message : err)); }
    runCycle_();
  });
}

/**
 * Стёрли название (имя сотрудника, площадки, события) — вся остальная строка стирается тоже: телефон, роли, галочки, цвета.
 * Оформление строки (рамки, списки, галочки) остаётся, исчезает только содержимое.
 */
function clearOrphanRows_(e) {
  if (!e || !e.range) return;
  const raw = e.range.getSheet();
  const tab = raw.getName();
  if (!HEADER_TESTS_[tab]) return;
  const T = topOffset_(raw, tab);
  const r1 = e.range.getRow(), r2 = e.range.getLastRow();
  const first = T + 2;
  if (r2 < first) return;
  const cols = Math.max(raw.getLastColumn(), 6);
  const head = raw.getRange(T + 1, 1, 1, cols).getDisplayValues()[0].map((x) => String(x).trim());
  let key = 0;
  if (tab === TABS.staff) { const plan = columnPlan("staff", head); key = plan ? plan.perm[0] : 0; }
  else if (tab === TABS.schedule) { const i = head.findIndex((x) => /^(событие|спектакль|мероприят)/i.test(x)); key = i >= 0 ? i : 3; }
  const c1 = e.range.getColumn(), c2 = e.range.getLastColumn();
  if (key + 1 < c1 || key + 1 > c2) return; // правили не название
  const multi = r2 > r1 || c2 > c1;
  const erased = multi ? e.value === undefined : (e.value === undefined || String(e.value) === "") && e.oldValue !== undefined && String(e.oldValue).trim() !== "";
  if (!erased) return;
  const from = Math.max(r1, first);
  const block = raw.getRange(from, 1, r2 - from + 1, cols).getDisplayValues();
  const aria = [];
  block.forEach((row, i) => {
    if (String(row[key]).trim() !== "") return; // название на месте
    const a = String(row[0]).trim();
    if (tab === TABS.schedule && (MONTH_ROW_RE.test(a) || a === PAST_DIVIDER_)) return; // шапка месяца — не событие
    if (!row.some((x, k) => k !== key && String(x).trim() !== "")) return; // и так пусто
    aria.push(from + i);
  });
  aria.forEach((r) => raw.getRange(r, 1, 1, cols).clearContent());
  if (aria.length) { dropAllCaches_(); bumpRev_(); }
}

// ---------- точки входа ----------
const json_ = (obj) => ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
const ok_ = () => ContentService.createTextOutput("ok");

function doGet(e) {
  if (e && e.parameter && e.parameter.warm) prop_("SHEET_ID"); // «прогрев»: посредник стучится раз в минуту, чтобы скрипт не засыпал (иначе первый ответ бота ждёт 5–12 секунд)
  return ok_();
}

/** Сюда приходят: (1) сообщения Telegram (через посредника, с ?secret=), (2) запросы приложения (JSON с полем path). */
function doPost(e) {
  try {
    if (e && e.parameter && e.parameter.secret) return e.parameter.vk ? vkUpdate_(e) : telegramUpdate_(e);
    if (!e || !e.postData || String(e.postData.contents || "").length > 220000) return json_({error: "Запрос слишком большой", _status: 413});
    const req = JSON.parse(e.postData.contents);
    if (!req || typeof req.path !== "string" || req.path.indexOf("/api/") !== 0) return json_({error: "Не найдено", _status: 404});
    return json_(apiCall_(req));
  } catch (err) {
    const why = String(err && err.message ? err.message : err);
    console.error(why);
    try { diag_("API: ОШИБКА — " + why); } catch (e2) { /* журнал недоступен */ }
    return json_({error: "Что-то пошло не так. Попробуйте ещё раз.", _status: 500}); // со статусом 500 приложение не считает правку сохранённой и пробует снова
  }
}

const NOTIFY_QUIET_MS = 8000; // сколько должно пройти без новых правок, прежде чем рассылать уведомления
function apiCall_(req) {
  const call = () => handleApi({method: req.method || "GET", path: req.path, token: req.token, body: req.body || {}}, {
    store: store_(),
    secret: secret_(),
    announce: announce_,
    notifyTask: (phone, text) => {
      store_().chats().filter(c => c.phone === phone).forEach(c => {
        try { SENDERS[c.channel].send(c.chatId, esc(text), appButton(prop_("APP_URL"))); }
        catch (err) { console.error("Уведомление о задаче: " + String(err)); }
      });
    },
    saveReport: saveReport_,
    afterVenues: () => { PropertiesService.getScriptProperties().setProperty("regroup", "1"); occupancyNow_(); }, // цвета в таблице занятости обновляются сразу
    getRev: getRev_,
    bumpRev: bumpRev_,
    // после правки сразу рассылаем уведомления (не ждём таймера); ошибки рассылки не ломают сохранение
    // после правки из приложения уведомления не уходят сразу: ждём короткую тишину, чтобы несколько правок подряд дали ОДНО сообщение.
    // Приложение само просит разослать через ~10 секунд после последней правки (/api/flush); если оно закрыто — разошлёт минутный таймер.
    afterChange: () => { const p = PropertiesService.getScriptProperties(); p.setProperty("regroup", "1"); occupancyNow_(); p.setProperty("dirty", String(Date.now())); },
    flush: () => {
      const p = PropertiesService.getScriptProperties();
      const dirty = Number(p.getProperty("dirty") || 0);
      if (!dirty) return {pending: false};
      if (Date.now() - dirty < NOTIFY_QUIET_MS) return {pending: true}; // правки ещё идут: подождём
      p.deleteProperty("dirty");
      p.setProperty("last_cycle", String(Date.now()));
      try { runCycle_(); } catch (err) { console.error(String(err && err.message ? err.message : err)); }
      return {pending: false};
    },
  });
  const lockFree = !req.method || req.method === "GET"; // чтение блокировку не держит
  const r = lockFree ? call() : withLock_(call);
  return Object.assign({}, r.body, {_status: r.status});
}

function telegramUpdate_(e) {
  if (e.parameter.secret !== prop_("WEBHOOK_SECRET")) return ok_();
  const update = JSON.parse(e.postData.contents);
  const cache = CacheService.getScriptCache();
  if (cache.get("u" + update.update_id)) return ok_(); // Telegram может прислать то же сообщение повторно
  cache.put("u" + update.update_id, "1", 21600);
  const ev = telegramEvent(update);
  if (ev) {
    const t0 = Date.now();
    netMs_ = 0;
    const run = () => handleMessage({store: store_(), channel: SENDERS.telegram, ev, appUrl: prop_("APP_URL") || "", now: Date.now(), publishers: publishers_(), log: diag_});
    try {
      if (READ_ONLY_RE_.test(ev.text || "")) run(); else withLock_(run); // чтение расписания блокировки не требует
      diag_("TG " + speed_(ev, t0));
      refreshAvatar_("telegram", ev);
    } catch (err) {
      diag_("TG: ОШИБКА — " + (err && err.message ? err.message : (err && err.constructor && err.constructor.name) || err));
    }
  }
  return ok_();
}

/** Сообщения ВКонтакте (Callback API через посредника). Подтверждение адреса отдаёт посредник; здесь на случай прямого обращения. */
const READ_ONLY_RE_ = /^\/(shifts|schedule)(@\w+)?\s*$/i; // команды, которые только читают таблицу

/** Строка про скорость: сколько секунд сообщение шло до скрипта и сколько скрипт его обрабатывал (без текста сообщения: там может быть логин). */
function speed_(ev, t0) {
  const lag = ev.date ? Math.max(0, Math.round(t0 / 1000 - ev.date)) + " с" : "?";
  const cmd = (/^\/\w+/.exec(ev.text || "") || ["текст"])[0];
  return cmd + ": доставка до скрипта " + lag + ", обработка " + (Date.now() - t0) + " мс, из них отправка в мессенджер " + netMs_ + " мс";
}

/** Короткий журнал для диагностики: лист «_лог» в таблице (время | сообщение). Секреты и токены сюда не пишем. */
function diag_(text) {
  try {
    const book = new GasBook();
    book.ensure("_лог", ["Время (МСК)", "Событие"]);
    const sh = book.sheet("_лог");
    if (sh.getLastRow() > 300) sh.deleteRows(2, 150);
    book.append("_лог", [Utilities.formatDate(new Date(), "Europe/Moscow", "dd.MM HH:mm:ss"), String(text).slice(0, 300)]);
  } catch (err) { console.error("не удалось записать журнал: " + (err && err.message)); }
}

function vkUpdate_(e) {
  try {
    if (e.parameter.secret !== prop_("WEBHOOK_SECRET")) { diag_("VK: пропущено — secret в адресе воркера (GAS_URL) не совпал с WEBHOOK_SECRET"); return ok_(); }
    const update = JSON.parse(e.postData.contents);
    if (update.type === "confirmation") return ContentService.createTextOutput(prop_("VK_CONFIRM") || "");
    if (prop_("VK_SECRET") && update.secret !== prop_("VK_SECRET")) { diag_("VK: пропущено — секретный ключ Callback API не совпал с VK_SECRET"); return ok_(); }
    const ev = vkEvent(update);
    if (!ev) { diag_("VK: пропущено — событие «" + update.type + "» не личное сообщение человека"); return ok_(); }
    const cache = CacheService.getScriptCache();
    const dedupe = "v" + (ev.eventId || ev.chatId + ":" + ev.text);
    if (cache.get(dedupe)) { diag_("VK: повтор того же события, пропущено"); return ok_(); } // ВК повторяет событие, если ответ задержался
    cache.put(dedupe, "1", 21600);
    const t0 = Date.now();
    netMs_ = 0;
    const run = () => handleMessage({store: store_(), channel: SENDERS.vk, ev, appUrl: prop_("APP_URL") || "", now: Date.now(), publishers: publishers_(), log: diag_, lookupName: () => vkName_(ev.chatId)});
    if (READ_ONLY_RE_.test(ev.text || "")) run(); else withLock_(run); // чтение расписания блокировки не требует
    diag_("VK: сообщение от " + ev.chatId + " обработано, ответ отправлен. " + speed_(ev, t0));
    refreshAvatar_("vk", ev);
  } catch (err) {
    diag_("VK: ОШИБКА — " + (err && err.message ? err.message : (err && err.constructor && err.constructor.name) || err));
  }
  return ok_();
}

// ---------- установка ----------
function setup() {
  const p = PropertiesService.getScriptProperties();
  propsMemo_ = null;
  if (!p.getProperty("WEBHOOK_SECRET")) p.setProperty("WEBHOOK_SECRET", Utilities.getUuid().replace(/-/g, ""));
  secret_();
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t)); // не forEach(deleteTrigger): тот передаёт лишние параметры
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  ScriptApp.newTrigger("onSheetChange").forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger("onSheetChange").forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger("everyMinute").timeBased().everyMinutes(1).create();
  new GasBook().ensure(TABS.chats, SUBS_HEADER);
  new GasBook().ensure(TABS.venues, VENUES_HEADER);
  console.log("Готово: таймеры созданы. Теперь запустите setWebhook() и styleSheets().");
}

/** Только адрес сайта из ссылки (в Apps Script нет встроенного URL); секретную часть не показываем. */
const hostOf_ = (u) => String(u || "").replace(/^https?:\/\/([^\/?#]+).*$/, "$1");

/**
 * Говорит Telegram, куда присылать сообщения. Если задано RELAY_URL (посредник Cloudflare), сообщения идут через него:
 * Apps Script отвечает на POST перенаправлением (302), Telegram считает это ошибкой и тормозит.
 */
function setWebhook() {
  let target = prop_("RELAY_URL");
  if (!target) {
    const url = prop_("WEBAPP_URL"); // из редактора getUrl() отдаёт тестовый адрес /dev (даёт Telegram ошибку 401)
    if (!url || !/\/exec$/.test(url)) throw new Error("Нужен адрес веб-приложения, оканчивающийся на /exec (свойство WEBAPP_URL) или RELAY_URL.");
    target = url + "?secret=" + encodeURIComponent(prop_("WEBHOOK_SECRET"));
  }
  console.log("Вебхук будет на: " + hostOf_(target));
  const r = UrlFetchApp.fetch("https://api.telegram.org/bot" + prop_("TELEGRAM_BOT_TOKEN") + "/setWebhook", {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    payload: JSON.stringify({url: target, allowed_updates: ["message"]}),
  });
  console.log(r.getContentText());
}

/** Показывает состояние вебхука (ошибки доставки, очередь). */
function webhookInfo() {
  const r = UrlFetchApp.fetch("https://api.telegram.org/bot" + prop_("TELEGRAM_BOT_TOKEN") + "/getWebhookInfo", {muteHttpExceptions: true});
  const info = JSON.parse(r.getContentText()).result || {};
  console.log(JSON.stringify({host: hostOf_(info.url), pending: info.pending_update_count, last_error: info.last_error_message}));
}

function deleteWebhook() {
  UrlFetchApp.fetch("https://api.telegram.org/bot" + prop_("TELEGRAM_BOT_TOKEN") + "/deleteWebhook", {muteHttpExceptions: true});
}

// ---------- оформление таблицы (запустить один раз: styleSheets) ----------
const C = {navy: "#1B3560", head: "#04A9F1", blue: "#0A96DC", light: "#D4F1FC", cream: "#FBF6DC", coral: "#F04E4A", orange: "#F2961E", white: "#FFFFFF"};
const MONTH_ROW_RE = /^[А-ЯЁ]+ \d{4}$/;
const ROLE_LIST = ["Админ", "Редактор", "Читатель", "Заблокирован", "Заявка"];

/** Один раз вставляет пару пустых строк над шапкой на главных листах: сюда можно поместить свою «шапку» (название, логотип). */
function ensureTopRows_(ss) {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty("TOP_ROWS_DONE")) return;
  p.setProperty("TOP_ROWS_DONE", "1");
  const n = Number(p.getProperty("TOP_ROWS") || TOP_ROWS_DEFAULT_);
  if (!(n > 0)) return;
  [TABS.schedule, TABS.staff, TABS.venues].forEach((name) => {
    const raw = ss.getSheetByName(name);
    if (!raw || raw.getLastRow() < 1) return;
    const first = raw.getRange(1, 1, 1, Math.max(raw.getLastColumn(), 1)).getDisplayValues()[0].map((x) => String(x).trim());
    if (!HEADER_TESTS_[name](first)) return; // шапка не в первой строке (сверху уже что-то есть) или не узнана: ничего не вставляем
    raw.insertRowsBefore(1, n);
    const lastCol = Math.max(raw.getLastColumn(), 4);
    raw.getRange(1, 1, n, lastCol).setBackground(C.head); // фон под вашу картинку совпадает с шапкой таблицы: нет резкого перехода
    for (let r = 1; r <= n; r++) raw.setRowHeight(r, 44);
    try { raw.setFrozenRows(n + 1); const fc = FROZEN_COLS_[name] || 0; if (fc) raw.setFrozenColumns(fc); } catch (e) { /* закрепление не обязательно */ }
  });
  dropAllCaches_();
  CacheService.getScriptCache().removeAll(Object.keys(HEADER_TESTS_).map((t) => "TOP:" + t));
}

function styleSheets() {
  dropAllCaches_();
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  ensureTopRows_(ss);
  migrateSchedule();
  const book = new GasBook();
  book.ensure(TABS.venues, VENUES_HEADER);
  seedVenues_(book);
  fillVenueColors_();
  styleStaff_(tabSheet_(ss, TABS.staff));
  dropAllCaches_(); // «Сотрудники» только что поменялись: дальше читаем их заново
  renderPeopleList_();
  syncRoleColumns_();
  ensureEventIds_();
  styleSchedule_(tabSheet_(ss, TABS.schedule));
  styleVenues_(tabSheet_(ss, TABS.venues));
  const chats = ss.getSheetByName(TABS.chats);
  if (chats) styleHeader_(chats, 4);
  renderOccupancy_();
  tidyStaff_(); // убирает «хвост» из пустых строк-заготовок и поднимает заявки, улетевшие вниз
  hideHelperSheets_(ss);
  dropAllCaches_();
  console.log("Таблица оформлена.");
}

/**
 * Старый лист (Дата/Время | Спектакль/Сцена | роли) -> новый (Дата | Начало | Конец | Событие | Площадка | роли).
 * Перед переносом делается копия листа «Расписание (копия …)». Если лист уже новый, ничего не делает.
 */
function migrateSchedule() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  const sheet = tabSheet_(ss, TABS.schedule);
  const table = new GasBook().get(TABS.schedule);
  if (layoutOf(table).v === 2) { console.log("Расписание уже в новом формате."); return; }
  const stamp = Utilities.formatDate(new Date(), "Europe/Moscow", "dd.MM HH:mm");
  sheet.copyTo(ss).setName(TABS.schedule + " (копия " + stamp + ")");
  const next = migrateTable(table, todayIso(Date.now()));
  sheet.getDataRange().breakApart();
  sheet.clear();
  sheet.getRange(1, 1, next.length, next[0].length).setNumberFormat("@").setValues(next);
  console.log("Расписание перенесено в новый формат (строк: " + (next.length - 1) + "). Копия старого листа сохранена.");
}

/** В листе «Площадки» после переноса оказываются все площадки, уже встречающиеся в расписании. */
function seedVenues_(book) {
  if (book.get(TABS.venues).length > 1) return;
  const seen = {};
  parseEvents(book.get(TABS.schedule), todayIso(Date.now())).forEach((e) => {
    const key = norm(e.hall);
    if (e.hall && !seen[key]) { seen[key] = true; book.append(TABS.venues, [e.hall.charAt(0).toUpperCase() + e.hall.slice(1), ""]); }
  });
}

function styleHeader_(sheet, cols) {
  sheet.getRange(1, 1, 1, cols).setBackground(C.head).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center")
    .setVerticalAlignment("middle").setWrap(true);
  sheet.setRowHeight(1, 44);
  sheet.setFrozenRows(1);
  paintTopRows_(sheet, cols);
}

/** Строки над шапкой (место под ваш баннер) закрашены цветом шапки на всю ширину таблицы, в том числе под новыми колонками. Уже закрашенное вами другим цветом не трогаем. */
function paintTopRows_(sheet, cols) {
  const T = sheet.top || 0;
  if (!T || !sheet.raw) return;
  const rng = sheet.raw.getRange(1, 1, T, Math.max(cols, sheet.raw.getLastColumn(), 1));
  const bg = rng.getBackgrounds();
  const next = bg.map((row) => row.map((c) => (!c || String(c).toLowerCase() === "#ffffff" ? C.head : c)));
  rng.setBackgrounds(next);
}

/** Всё правее последней колонки таблицы (шапка, списки, цвета, галочки от удалённых колонок) очищается, в том числе в строках над шапкой. */
function clearTail_(sheet, cols) {
  try {
    const raw = sheet.raw || sheet;
    const maxC = raw.getMaxColumns();
    if (maxC <= cols) return;
    const tail = raw.getRange(1, cols + 1, raw.getMaxRows(), maxC - cols);
    tail.breakApart(); tail.clear(); tail.clearDataValidations();
  } catch (e) { diag_("Хвост справа: " + String(e && e.message ? e.message : e)); }
}

/** Шапки месяцев («СЕНТЯБРЬ 2026»), заголовки колонок, чередование строк. */
function styleSchedule_(sheet) {
  const today = todayIso(Date.now());
  fixMonths_(sheet, true);

  // 2) оформление
  const lastRow = Math.max(2, sheet.getLastRow());
  const cols = Math.max(2, sheet.getLastColumn());
  const all = sheet.getRange(2, 1, lastRow - 1, cols);
  try { sheet.getRange(2, 1, lastRow - 1, Math.max(sheet.getMaxColumns(), cols)).breakApart(); } catch (e) { /* объединений нет */ } // строки месяцев объединены на прежнюю ширину (колонку убрали или добавили): объединяем заново
  all.setBackground(C.white).setFontColor(C.navy).setWrap(true).setVerticalAlignment("top").setNumberFormat("@")
    .setBorder(true, true, true, true, true, true, "#9CB6D3", SpreadsheetApp.BorderStyle.SOLID);
  styleHeader_(sheet, cols);
  const all2 = sheet.getRange(1, 1, sheet.getLastRow(), 1).getDisplayValues();
  for (let r = 2; r <= all2.length; r++) {
    if (String(all2[r - 1][0]).trim() === PAST_DIVIDER_) {
      sheet.getRange(r, 1, 1, cols).merge().setBackground("#B8C4D6").setFontColor(C.navy).setFontWeight("bold").setHorizontalAlignment("center").setVerticalAlignment("middle");
      sheet.setRowHeight(r, 28);
      continue;
    }
    if (!MONTH_ROW_RE.test(String(all2[r - 1][0]).trim())) continue;
    const row = sheet.getRange(r, 1, 1, cols);
    row.merge().setBackground(C.navy).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center").setVerticalAlignment("middle").setFontSize(13);
    sheet.setRowHeight(r, 38);
  }
  const lay = layoutOf([sheet.getRange(1, 1, 1, Math.max(2, sheet.getLastColumn())).getDisplayValues()[0]]);
  if (lay.v === 2) {
    [110, 80, 80, 260, 160].forEach((w, i) => sheet.setColumnWidth(i + 1, w));
    for (let c = 6; c <= cols; c++) sheet.setColumnWidth(c, 160);
    sheet.getRange(2, 2, Math.max(sheet.getMaxRows() - 1, 1), 2).setHorizontalAlignment("center");
    // площадка — выпадающий список из листа «Площадки» (можно вписать и новую)
    const venues = tabSheet_(sheet.getParent(), TABS.venues);
    if (venues) sheet.getRange(2, 5, Math.max(sheet.getMaxRows() - 1, 1), 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInRange(venues.getRange("A2:A300"), true).setAllowInvalid(true).build());
  } else {
    sheet.setColumnWidth(1, 120);
    sheet.setColumnWidth(2, 260);
    for (let c = 3; c <= cols; c++) sheet.setColumnWidth(c, 160);
  }
  clearTail_(sheet, cols);
  sheet.setConditionalFormatRules(scheduleRules_(sheet));
  groupMonths_(sheet, true);
  applyPeopleValidation_(sheet);
}

const monthTitle_ = monthTitleOf;
const dateOfRow_ = (cell, today) => { const m = String(cell).match(/^\s*(\d{1,2}\.\d{2}(?:\.\d{2,4})?)/); return m ? parseDate(m[1], today) : null; };
const monthRowTitle_ = (row) => { const f = row.filter((c) => String(c).trim() !== ""); return f.length === 1 && MONTH_ROW_RE.test(String(f[0]).trim()) ? String(f[0]).trim() : null; };

/**
 * Месяцы должны идти друг за другом без повторов: у каждого события шапка именно его месяца, шапки по порядку.
 * Если это не так (событие вписали не на своё место, дату поменяли, шапка задублировалась), лист пересобирается:
 * события сортируются по дате (внутри одной даты порядок сохраняется), старые шапки убираются, ставятся новые.
 */
const PAST_DIVIDER_ = "▼ ПРОШЕДШИЕ МЕСЯЦЫ";
const PAST_GAP_ = 5; // свободных строк под актуальными месяцами, прежде чем начнётся блок прошлого. Заполнили одну — таблица сама добавляет ещё одну, их всегда ровно столько
const isDividerRow_ = (row) => String(row[0] || "").trim() === PAST_DIVIDER_;
const isBlankRow_ = (row) => row.every((c) => String(c).trim() === "");

const MONTHS_FROM_ = "2026-09"; // с какого месяца ведётся таблица: начиная с него шапки есть всегда, даже у пустых месяцев (можно поменять свойством MONTHS_FROM)
const MONTHS_KEEP_ = 12; // дальше года назад шапки не показываем (старые события уходят в «Архив»)
/** Первые числа нужных месяцев: от начала ведения (но не глубже года назад) до текущего. Будущие месяцы появляются, когда в них вносят события. */
function wantedMonths_(today) {
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  const from = String(prop_("MONTHS_FROM") || MONTHS_FROM_);
  const floor = new Date(Date.UTC(y, m - 1 - MONTHS_KEEP_, 1)).toISOString().slice(0, 7);
  let start = from > floor ? from : floor;
  if (start > today.slice(0, 7)) start = today.slice(0, 7);
  const out = [];
  for (let k = 0; k < 400; k++) {
    const d = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1 + k, 1)).toISOString().slice(0, 10);
    if (d.slice(0, 7) > today.slice(0, 7)) break;
    out.push(d);
  }
  return out;
}

function monthsDisordered_(rows, today) {
  let current = "";
  let last = null;
  let pastHead = -1; // номер строки первой шапки прошедшего месяца
  let divider = -1;
  const seen = {};
  for (let r = 1; r < rows.length; r++) {
    if (isDividerRow_(rows[r])) { if (divider >= 0) return true; divider = r; continue; }
    const t = monthRowTitle_(rows[r]);
    if (t) {
      if (seen[t]) return true;
      seen[t] = true; current = t;
      const m = MONTHS_UP.indexOf(t.split(" ")[0]);
      if (pastHead < 0 && rankOf(t.split(" ")[1] + "-" + String(m + 1).padStart(2, "0") + "-01", today)[0] === 1) pastHead = r;
      continue;
    }
    const d = dateOfRow_(rows[r][0], today);
    if (!d) continue;
    const rank = rankOf(d, today);
    if ((last && cmpRank(rank, last) < 0) || monthTitle_(d) !== current) return true;
    last = rank;
  }
  for (const first of wantedMonths_(today)) if (!seen[monthTitle_(first)]) return true; // шапки нужных месяцев должны быть всегда, даже если событий в них нет
  // разделитель стоит прямо перед первым прошедшим месяцем, перед ним ровно PAST_GAP_ пустых строк; без прошлого разделителя нет
  if (pastHead < 0) return divider >= 0;
  if (divider < 0 || divider !== pastHead - 1) return true;
  for (let k = 1; k <= PAST_GAP_; k++) if (!rows[divider - k] || !isBlankRow_(rows[divider - k])) return true;
  return divider - PAST_GAP_ - 1 >= 1 && isBlankRow_(rows[divider - PAST_GAP_ - 1]);
}

function rebuildMonths_(sheet) {
  const today = todayIso(Date.now());
  const lastRow = sheet.getLastRow();
  const cols = Math.max(2, sheet.getLastColumn());
  const data = sheet.getRange(1, 1, lastRow, cols).getValues();
  const body = [];
  let key = "0000-00-00";
  const rankOfKey = (k) => (k === "0000-00-00" ? [-1, 0, ""] : rankOf(k, today));
  data.slice(1).forEach((row) => {
    if (monthRowTitle_(row) !== null || isDividerRow_(row)) return; // старые шапки и разделитель убираем, новые поставим сами
    if (row.every((c) => String(c).trim() === "")) return; // пустые строки внутри не нужны
    const d = dateOfRow_(row[0], today);
    if (d) key = d; // строка без понятной даты остаётся рядом с предыдущей
    body.push({row, key, n: body.length});
  });
  const haveMonth = new Set(body.filter((b) => b.key !== "0000-00-00").map((b) => monthTitle_(b.key)));
  wantedMonths_(today).forEach((first) => { if (!haveMonth.has(monthTitle_(first))) body.push({row: null, key: first, n: -1}); }); // пустой месяц: только шапка
  body.sort((a, b) => cmpRank(rankOfKey(a.key), rankOfKey(b.key)) || a.n - b.n);
  const out = [];
  let title = "";
  let dividerDone = false;
  body.forEach((b) => {
    const t = b.key === "0000-00-00" ? "" : monthTitle_(b.key);
    if (t && t !== title) {
      if (rankOfKey(b.key)[0] === 1 && !dividerDone && out.length) { // перед прошедшими месяцами — всегда одинаковый просвет и разделитель
        for (let k = 0; k < PAST_GAP_; k++) out.push(Array(cols).fill(""));
        out.push([PAST_DIVIDER_].concat(Array(cols - 1).fill("")));
        dividerDone = true;
      }
      out.push([t].concat(Array(cols - 1).fill(""))); title = t;
    }
    if (b.row) out.push(b.row);
  });
  const range = sheet.getRange(2, 1, Math.max(lastRow - 1, 1), cols);
  for (let r = 2; r <= lastRow; r++) { const d = sheet.getRowGroupDepth(r); if (d > 0) sheet.getRange(r, 1, 1, 1).shiftRowGroupDepth(-d); }
  sheet.getDataRange().breakApart();
  range.clear();
  if (out.length) sheet.getRange(2, 1, out.length, cols).setNumberFormat("@").setValues(out);
  sheet.autoResizeRows(2, Math.max(lastRow - 1, out.length, 1)); // высоты строк от удалённых событий больше не нужны
  console.log("Месяцы пересобраны по порядку (строк: " + out.length + ").");
}

/** Приводит месяцы в порядок: пересборка, если они перепутаны, иначе только недостающие шапки. */
function fixMonths_(sheet, force) {
  if (sheet.getLastRow() < 2) { // в листе нет ни одного события: шапка текущего месяца всё равно нужна
    const head = sheet.getLastRow() >= 1 ? sheet.getRange(1, 1, 1, Math.max(2, sheet.getLastColumn())).getDisplayValues() : [];
    if (!head.length || layoutOf(head).v !== 2) return 0;
    sheet.getRange(2, 1).setNumberFormat("@").setValue(monthTitle_(todayIso(Date.now())));
    return 1;
  }
  const rows = sheet.getRange(1, 1, sheet.getLastRow(), Math.max(2, sheet.getLastColumn())).getDisplayValues();
  if (layoutOf(rows).v !== 2) return force ? ensureMonthHeaders_(sheet) : 0; // старый формат ещё не перенесён: порядок не трогаем
  const plan = columnPlan("schedule", rows[0]);
  if (plan && plan.perm[0] !== 0) return 0; // колонку «Дата» переставили: порядок наводить не будем, пока не вернут вид
  if (monthsDisordered_(rows, todayIso(Date.now()))) { rebuildMonths_(sheet); return 1; }
  return ensureMonthHeaders_(sheet);
}

const colLetter_ = (n) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
/** Цвет текста на цветной ячейке: тёмный на светлых цветах, белый на тёмных. */
const inkHex_ = (hex) => { const n = parseInt(String(hex).slice(1), 16); return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 170 ? C.navy : C.white; };

/**
 * Правила окраски «Расписания»: выбранная площадка красится в свой цвет (правило выше всех), остальное — чередование строк белый / светло-голубой
 * (кроме шапок месяцев). Правилами, чтобы новые строки красились сами.
 */
function scheduleRules_(sheet) {
  const cols = Math.max(2, sheet.getLastColumn());
  const rows = Math.max(sheet.getMaxRows() - 1, 1);
  const banding = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=AND(ISEVEN(ROW()),$A' + (2 + (sheet.top || 0)) + '<>"",NOT(REGEXMATCH($A' + (2 + (sheet.top || 0)) + ',"^[А-ЯЁ]+ [0-9]{4}$")),LEFT($A' + (2 + (sheet.top || 0)) + ',1)<>"▼")')
    .setBackground(C.light).setRanges([sheet.getRange(2, 1, rows, cols)]).build();
  const head = sheet.getRange(1, 1, 1, cols).getDisplayValues()[0];
  const out = [];
  const plan = layoutOf([head]).v === 2 ? columnPlan("schedule", head) : null;
  if (plan) {
    const hall = sheet.getRange(2, plan.perm[4] + 1, rows, 1);
    const letter = colLetter_(plan.perm[4] + 1);
    store_().venueList().forEach((v) => out.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=LOWER(TRIM($' + letter + (2 + (sheet.top || 0)) + '))=LOWER("' + v.name.replace(/"/g, '""') + '")')
      .setBackground(v.hex).setFontColor(inkHex_(v.hex)).setBold(true).setRanges([hall]).build()));
  }
  // собрание (тип хранится в скрытом листе «_события» по ID события): вся строка в золотистой заливке, название жирным; цвет площадки остаётся
  const idIdx = head.findIndex((x) => isIdColumn(x));
  if (plan && idIdx >= 0) {
    const idL = colLetter_(idIdx + 1);
    const isMeeting = '=COUNTIFS(INDIRECT("\'' + TABS.meta + '\'!A:A"),$' + idL + (2 + (sheet.top || 0)) + ',INDIRECT("\'' + TABS.meta + '\'!B:B"),"meeting")>0';
    const titleRange = sheet.getRange(2, plan.perm[3] + 1, rows, 1);
    out.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(isMeeting).setBackground("#FFE8A3").setBold(true).setRanges([titleRange]).build());
    out.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(isMeeting).setBackground("#FFF1C2").setRanges([sheet.getRange(2, 1, rows, cols)]).build());
  }
  return out.concat([banding]);
}

/** Шапка месяца перед первым событием каждого месяца, если её нет (снизу вверх, чтобы номера строк не съезжали). Возвращает, сколько добавлено. */
function ensureMonthHeaders_(sheet) {
  const today = todayIso(Date.now());
  const values = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), 1).getDisplayValues();
  const heads = [];
  let prevMonth = "";
  for (let r = 2; r <= values.length; r++) {
    const cell = String(values[r - 1][0]).trim();
    if (MONTH_ROW_RE.test(cell)) { prevMonth = cell; continue; }
    const m = cell.match(/^\s*(\d{1,2}\.\d{2}(?:\.\d{2,4})?)/);
    const d = m ? parseDate(m[1], today) : null;
    if (!d) continue;
    const title = MONTHS_UP[+d.slice(5, 7) - 1] + " " + d.slice(0, 4);
    if (title !== prevMonth) { heads.push({row: r, title}); prevMonth = title; }
  }
  heads.reverse().forEach((h) => { sheet.insertRowBefore(h.row); sheet.getRange(h.row, 1).setNumberFormat("@").setValue(h.title); });
  return heads.length;
}

/**
 * Каждый месяц — группа строк под шапкой: слева значок «−/+» сворачивает месяц целиком.
 * Прошедшие месяцы свёрнуты по умолчанию; то, как человек развернул или свернул месяц руками, сохраняем.
 */
function groupMonths_(sheet, fresh) {
  const last = sheet.getLastRow();
  if (last < 2) return;
  const today = todayIso(Date.now());
  const col = sheet.getRange(1, 1, last, 1).getDisplayValues();
  const months = [];
  for (let r = 2; r <= last; r++) {
    const t = String(col[r - 1][0]).trim();
    if (MONTH_ROW_RE.test(t)) months.push({head: r, title: t, end: r, closed: false});
    else if (t === PAST_DIVIDER_) { if (months.length) { const lm = months[months.length - 1]; lm.closed = true; lm.end = r - 1; } } // блок последнего актуального месяца включает свободные строки под ним: свернули — шапка октября оказалась прямо над разделителем и сентябрём
    else if (months.length && !months[months.length - 1].closed && !isBlankRow_([col[r - 1][0]])) months[months.length - 1].end = r; // пустые строки и разделитель в группу месяца не входят
  }
  if (!months.length) return;
  const thisMonth = MONTHS_UP[+today.slice(5, 7) - 1] + " " + today.slice(0, 4);
  const monthIdx = (t) => +t.split(" ")[1] * 12 + MONTHS_UP.indexOf(t.split(" ")[0]);
  const tail = months[months.length - 1];
  if (monthIdx(tail.title) < monthIdx(thisMonth) && sheet.getMaxRows() > last + 1) sheet.deleteRows(last + 1, sheet.getMaxRows() - last - 1); // последний месяц прошедший: лишние пустые строки ниже него убираем, лист компактный
  const monthKey = (t) => { const i = MONTHS_UP.indexOf(t.split(" ")[0]); return t.split(" ")[1] + String(i + 100); };
  sheet.setRowGroupControlPosition(SpreadsheetApp.GroupControlTogglePosition.BEFORE);
  months.forEach((m) => {
    const rows = m.end - m.head;
    if (rows < 1) return;
    const isPast = monthIdx(m.title) < monthIdx(thisMonth);
    let collapsed = isPast; // прошедшие месяцы свёрнуты (шапка видна, строки спрятаны за «+»); развернули сами — так и остаётся
    if (!fresh) { const g = sheet.getRowGroup(m.head + 1, 1); if (g) collapsed = g.isCollapsed(); }
    const range = sheet.getRange(m.head + 1, 1, rows, 1);
    let depth = sheet.getRowGroupDepth(m.head + 1);
    if (depth > 1 || (depth === 1 && !sheet.getRowGroup(m.head + 1, 1))) { range.shiftRowGroupDepth(-depth); depth = 0; }
    if (depth === 0) range.shiftRowGroupDepth(1);
    const g = sheet.getRowGroup(m.head + 1, 1);
    if (g) { if (collapsed) g.collapse(); else g.expand(); }
  });
}

/**
 * Два тестовых сотрудника для проверки приложения «чужими глазами» (один раз, без повторов, если их удалят):
 *  • «Читатель Тестовый» — роль «Читатель», доступ есть: заходит в приложение и бот, но ничего не правит;
 *  • «Заблокированный Тестовый» — доступа нет (галочка «Доступ» снята): при входе увидит «Доступ закрыт».
 * Логины выдаются автоматически (колонка «Логин»). Номера выдуманные; удалить строки можно в любой момент.
 */
function seedTestUsers_(p) {
  if (p.getProperty("TEST_USERS")) return;
  p.setProperty("TEST_USERS", "1");
  try {
    const store = store_();
    const sheet = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.staff);
    const rows = store.book.get(TABS.staff);
    const cols = store.staffCols_(rows);
    const plan = columnPlan("staff", sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 6)).getDisplayValues()[0]);
    const phys = (virtual) => (plan ? plan.perm[virtual] : virtual);
    const people = [
      ["Читатель Тестовый", "9990000001", "Читатель", true, "Тестовый пользователь: проверка приложения от лица читателя. Можно удалить."],
      ["Заблокированный Тестовый", "9990000002", "Читатель", false, "Тестовый пользователь без доступа: вход должен быть закрыт. Можно удалить."],
    ];
    people.forEach(([name, phone, role, access, note]) => {
      const cur = store.book.get(TABS.staff);
      if (cur.some((r, i) => i > 0 && String(r[1] || "").replace(/\D/g, "").endsWith(phone))) return;
      let at = cur.findIndex((r, i) => i > 0 && !String(r[0] || "").trim() && !String(r[1] || "").trim());
      if (at < 0) at = cur.length;
      store.book.setCell(TABS.staff, at + 1, 1, name);
      store.book.setCell(TABS.staff, at + 1, 2, phone);
      store.book.setCell(TABS.staff, at + 1, 3, role);
      if (cols.access >= 0 && sheet) sheet.getRange(at + 1, phys(cols.access) + 1).setValue(access); // галочка «Доступ»
      if (cols.comment >= 0) store.book.setCell(TABS.staff, at + 1, cols.comment + 1, note);
    });
    dropAllCaches_();
    bumpRev_();
  } catch (err) { diag_("Тестовые пользователи: ОШИБКА — " + String(err && err.message ? err.message : err)); }
}

const STYLE_VERSION_ = "24"; // поднимайте, когда меняется оформление: таблица перестроится сама при ближайшем срабатывании таймера

/** После обновления кода один раз оформляет таблицу сама (то же, что ручной запуск styleSheets). */
function autoStyle_(p) {
  if (p.getProperty("STYLE_VER") === STYLE_VERSION_) return;
  p.setProperty("STYLE_VER", STYLE_VERSION_); // помечаем сразу: если что-то сломается, не повторяем каждую минуту
  try { styleSheets(); } catch (err) { console.error("Автооформление не удалось (запустите styleSheets вручную): " + String(err && err.message ? err.message : err)); }
}

/**
 * «Сотрудники»: новая колонка (вид деятельности) сразу получает галочки; у нового человека по умолчанию роль «Читатель» и доступ включён
 * (если не стоит «ЗАЯВКА» без одобрения: заявку одобряют, вписав ФИО — доступ включится сам).
 */
/**
 * Пустые строки «Сотрудников» должны быть пустыми: иначе лист кажется заполненным до самого низа и новые люди и заявки уходят за тысячную строку.
 * Убираем значения-заготовки («Читатель», FALSE) из строк без ФИО и телефона, а строки, залетевшие далеко вниз, поднимаем на первое свободное место.
 */
function cleanStaffRows_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return false;
  const cols = Math.max(sheet.getLastColumn(), 6);
  const head = sheet.getRange(1, 1, 1, cols).getDisplayValues()[0];
  const plan = columnPlan("staff", head);
  const nameIdx = plan ? plan.perm[0] : 0;
  const phoneIdx = plan ? plan.perm[1] : 1;
  const vals = sheet.getRange(2, 1, last - 1, cols).getValues();
  const real = (r) => String(r[nameIdx]).trim() !== "" || String(r[phoneIdx]).trim() !== "";
  const out = vals.map((r) => (real(r) ? r.slice() : r.map(() => "")));
  const STRAY_FROM = 100; // строки глубже этого номера считаем «улетевшими» (обычно их там быть не может)
  for (let i = STRAY_FROM; i < out.length; i++) {
    if (!real(out[i])) continue;
    const free = out.findIndex((r, k) => k < i && !real(r));
    if (free < 0) break;
    out[free] = out[i];
    out[i] = out[i].map(() => "");
  }
  if (JSON.stringify(out) === JSON.stringify(vals)) return false;
  sheet.getRange(2, 1, out.length, cols).setValues(out);
  return true;
}

function tidyStaff_() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  const sheet = tabSheet_(ss, TABS.staff);
  if (!sheet || sheet.getLastRow() < 1) return;
  const p = PropertiesService.getScriptProperties();
  if (cleanStaffRows_(sheet)) { dropAllCaches_(); bumpRev_(); }
  const data = sheet.getRange(1, 1, sheet.getLastRow(), Math.max(sheet.getLastColumn(), 6)).getDisplayValues();
  const head = data[0].map((x) => String(x).trim());
  const plan = columnPlan("staff", head);
  const sig = head.join("|");
  const accessIdx = head.findIndex((x) => /^доступ$/i.test(x));
  const canonical = !plan || !plan.modified; // колонки на своих местах: оформляем целиком; двигали — оформляем только то, что можно по названиям
  if (canonical && (accessIdx < 0 || p.getProperty("STAFF_HEAD") !== sig)) { styleStaff_(sheet); p.setProperty("STAFF_HEAD", sig); return tidyStaff_(); }
  if (!canonical && p.getProperty("STAFF_HEAD") !== sig) { // колонки переставили: новым колонкам-группам всё равно нужны галочки
    const fixed = plan.perm.slice(0, 4 + (accessIdx >= 0 ? 1 : 0));
    const rest = head.map((x, i) => ({x, i})).filter((c) => c.x && fixed.indexOf(c.i) < 0 && !/^(комментарий|статус входа|_id)$/i.test(c.x) && !c.x.startsWith(RESTORE_MARK));
    const rows = Math.max(sheet.getMaxRows() - 1, 1);
    rest.forEach((c) => sheet.getRange(2, c.i + 1, rows, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build()).setHorizontalAlignment("center"));
    p.setProperty("STAFF_HEAD", sig);
  }
  if (accessIdx < 0) return;
  const roleIdx = plan ? plan.perm[2] : 2;
  const nameIdx = plan ? plan.perm[0] : 0;
  let changed = false;
  for (let r = 2; r <= data.length; r++) {
    const name = String(data[r - 1][nameIdx]).trim();
    if (!name) continue;
    if (String(data[r - 1][roleIdx]).trim() === "" && !/^заявка/i.test(name)) { sheet.getRange(r, roleIdx + 1).setNumberFormat("@").setValue("Читатель"); changed = true; }
    if (/^заявка/i.test(String(data[r - 1][roleIdx]).trim()) && /^(true|да|1)$/i.test(String(data[r - 1][accessIdx]).trim())) { // поставили «Доступ» у заявки: теперь это обычный сотрудник
      sheet.getRange(r, roleIdx + 1).setNumberFormat("@").setValue("Читатель"); changed = true;
    }
    if (!isPendingRow(name, data[r - 1][roleIdx]) && String(data[r - 1][accessIdx]).trim() === "") { sheet.getRange(r, accessIdx + 1).setValue(true); changed = true; }
  }
  if (changed) { dropAllCaches_(); bumpRev_(); }
}

// ---------- «Вернуть исходный вид»: если колонки переставили, система подстраивается (ищет их по названиям), а в шапке появляется красная кнопка ----------
/** Ставит или убирает красную кнопку в шапке «Сотрудников» и «Расписания». */
function syncRestoreButtons_() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  Object.keys(PLAN_KIND_).forEach((tab) => {
    const sheet = ss.getSheetByName(tab);
    if (!sheet || sheet.getLastColumn() < 1) return;
    const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0].map((x) => String(x).trim());
    const plan = columnPlan(PLAN_KIND_[tab], head);
    const btn = head.findIndex((x) => x.startsWith(RESTORE_MARK));
    let lastIdx = -1;
    head.forEach((x, i) => { if (x && !x.startsWith(RESTORE_MARK)) lastIdx = i; });
    if (plan && plan.modified) {
      if (btn === lastIdx + 1) return; // уже на месте
      if (btn >= 0) sheet.getRange(1, btn + 1).clear();
      const cell = sheet.getRange(1, lastIdx + 2);
      cell.setNumberFormat("@").setValue(RESTORE_LABEL)
        .setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList([RESTORE_LABEL, RESTORE_CONFIRM], true).setAllowInvalid(false).build())
        .setBackground(C.coral).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center").setVerticalAlignment("middle").setWrap(true);
      sheet.setColumnWidth(lastIdx + 2, 200);
    } else if (btn >= 0) {
      sheet.getRange(1, btn + 1).clear();
    }
  });
}

/** Возвращает колонки в исходный порядок (данные переезжают вместе с колонками), заново оформляет лист и убирает кнопку. */
function restoreLayout_(sheet, kind) {
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return false;
  const data = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const plan = columnPlan(kind, data[0].map(String));
  if (!plan) return false;
  const filled = (r) => r.filter((c) => String(c).trim() !== "");
  const out = data.map((r, i) => {
    if (i === 0) return plan.labels.slice();
    const f = filled(r);
    if (f.length === 1 && MONTH_ROW_RE.test(String(f[0]).trim())) return plan.perm.map((_, j) => (j === 0 ? String(f[0]).trim() : "")); // шапка месяца остаётся шапкой
    return plan.perm.map((p) => (p >= 0 ? r[p] : ""));
  });
  sheet.getDataRange().breakApart();
  sheet.getRange(1, 1, lastRow, lastCol).clear();
  plan.perm.forEach((_, j) => { if (!out.some((r, i) => i > 0 && typeof r[j] === "boolean")) sheet.getRange(1, j + 1, lastRow, 1).setNumberFormat("@"); });
  sheet.getRange(1, 1, out.length, plan.perm.length).setValues(out);
  if (kind === "staff") styleStaff_(sheet); else styleSchedule_(sheet);
  dropAllCaches_();
  bumpRev_();
  return true;
}

/** Нажали в красной кнопке «Да, вернуть»: восстанавливаем лист. Возвращает true, если это было нажатие кнопки. */
function handleRestoreClick_(e) {
  try {
    const range = e && e.range;
    if (!range || range.getRow() !== 1) return false;
    if (String(e.value === undefined ? range.getValue() : e.value) !== RESTORE_CONFIRM) return false;
    const sheet = range.getSheet();
    const kind = PLAN_KIND_[sheet.getName()];
    if (!kind) return false;
    withLock_(() => { restoreLayout_(sheet, kind); syncRestoreButtons_(); });
    return true;
  } catch (err) { console.error("Возврат вида: " + String(err && err.message ? err.message : err)); return false; }
}

/** Следит за порядком в «Расписании»: шапки месяцев и сворачивание. Вызывается таймером после изменений. */
function tidySchedule_() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  const sheet = tabSheet_(ss, TABS.schedule);
  if (!sheet) return;
  const added = fixMonths_(sheet);
  if (added) { // добавили шапки или пересобрали порядок: оформляем лист заново, приложению сообщаем об изменении
    styleSchedule_(sheet);
    dropAllCaches_();
    bumpRev_();
    return;
  }
  groupMonths_(sheet, false);
  applyPeopleValidation_(sheet);
}

/** Видны только три листа: «Сотрудники», «Расписание», «Площадки». Остальные служебные прячем (они работают, как раньше). */
function hideHelperSheets_(ss) {
  const keep = [TABS.staff, TABS.schedule, TABS.venues, TABS.reports, TABS.archive];
  ss.getSheets().forEach((sh) => {
    const name = sh.getName();
    const helper = keep.indexOf(name) < 0;
    try { if (helper && !sh.isSheetHidden()) sh.hideSheet(); if (!helper && sh.isSheetHidden()) sh.showSheet(); } catch (e) { console.log("Лист «" + name + "» не скрыт: " + String(e.message || e)); }
  });
}

/** Роли выпадающим списком с цветом: Админ / Редактор / Читатель / Заблокирован. */
function styleStaff_(sheet) {
  const cols = Math.max(4, sheet.getLastColumn());
  if (String(sheet.getRange(1, 3).getValue()).trim() === "") sheet.getRange(1, 3).setValue("Роль");
  if (String(sheet.getRange(1, 4).getValue()).trim() === "" || /^логин$/i.test(String(sheet.getRange(1, 4).getValue()).trim())) sheet.getRange(1, 4).setValue("Код входа");
  styleHeader_(sheet, cols);
  const last = Math.max(sheet.getMaxRows(), 2);
  const rng = sheet.getRange(2, 3, last - 1, 1);
  // старые значения приводим к новым названиям
  if (sheet.getLastRow() > 1) {
    const n = sheet.getLastRow() - 1;
    const names = sheet.getRange(2, 1, n, 1).getValues();
    const cur = sheet.getRange(2, 3, n, 1).getValues();
    const next = cur.map(([v], i) => [String(names[i][0]).trim() === "" ? v : ({"": "Читатель"}[String(v).trim()] || (/директор/i.test(v) ? "Админ" : v))]); // пустые строки не трогаем
    sheet.getRange(2, 3, n, 1).setNumberFormat("@").setValues(next);
  }
  rng.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(ROLE_LIST, true).setAllowInvalid(false).build());
  const rule = (text, bg, fg) => SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(text).setBackground(bg).setFontColor(fg).setBold(true).setRanges([rng]).build();
  sheet.setConditionalFormatRules([rule("Админ", C.navy, C.white), rule("Редактор", C.blue, C.white), rule("Читатель", C.light, C.navy), rule("Заблокирован", C.coral, C.white), rule("Заявка", "#FFF2B3", C.navy)]);
  sheet.setColumnWidth(1, 240);
  sheet.setColumnWidth(2, 170);
  sheet.setColumnWidth(3, 150);
  sheet.setColumnWidth(4, 150);
  sheet.getRange(2, 4, Math.max(sheet.getMaxRows() - 1, 1), 1).setFontFamily("Roboto Mono").setHorizontalAlignment("center");

  // «Доступ» (галочка) и «Комментарий» — сразу правее «Логина»; у уже внесённых людей доступ включён, у строк «ЗАЯВКА» — выключен
  let head = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 4)).getDisplayValues()[0].map((x) => String(x).trim());
  if (head.findIndex((x, i) => i >= 4 && /^доступ$/i.test(x)) < 0) {
    sheet.insertColumnsBefore(5, 2);
    sheet.getRange(1, 5, 1, 2).setNumberFormat("@").setValues([["Доступ", "Комментарий"]]);
    const people = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues() : [];
    const ticks = people.map(([n]) => [String(n).trim() === "" ? "" : !/^заявка/i.test(String(n).trim())]); // пустые строки остаются пустыми
    if (ticks.length) sheet.getRange(2, 5, ticks.length, 1).setValues(ticks);
  } else if (head.findIndex((x, i) => i >= 4 && /^комментарий$/i.test(x)) < 0) {
    const at = head.length + 1;
    sheet.getRange(1, at).setNumberFormat("@").setValue("Комментарий");
  }
  head = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 4)).getDisplayValues()[0].map((x) => String(x).trim());
  if (head.findIndex((x, i) => i >= 4 && /^pin$/i.test(x)) < 0) {
    const pinAt = sheet.getLastColumn() + 1;
    sheet.getRange(1, pinAt).setNumberFormat("@").setValue("PIN");
    const statusAt = head.findIndex((x, i) => i >= 4 && /^статус входа$/i.test(x)) + 1;
    if (statusAt > 0 && sheet.getLastRow() > 1) {
      const old = sheet.getRange(2, 1, sheet.getLastRow() - 1, Math.max(statusAt, 4)).getDisplayValues();
      sheet.getRange(2, pinAt, old.length, 1).setNumberFormat("@").setValues(old.map((r) => [/^актив/i.test(String(r[statusAt - 1] || "")) ? String(r[3] || "") : ""]));
    }
  }
  head = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 4)).getDisplayValues()[0].map((x) => String(x).trim());
  if (head.findIndex((x, i) => i >= 4 && /^_id$/i.test(x)) < 0) sheet.getRange(1, sheet.getLastColumn() + 1).setNumberFormat("@").setValue("_ID");
  head = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 4)).getDisplayValues()[0].map((x) => String(x).trim());
  const accessCol = head.findIndex((x, i) => i >= 4 && /^доступ$/i.test(x)) + 1;
  const commentCol = head.findIndex((x, i) => i >= 4 && /^комментарий$/i.test(x)) + 1;
  const statusCol = head.findIndex((x, i) => i >= 4 && /^статус входа$/i.test(x)) + 1;
  const pinCol = head.findIndex((x, i) => i >= 4 && /^pin$/i.test(x)) + 1;
  const idCol = head.findIndex((x, i) => i >= 4 && /^_id$/i.test(x)) + 1;
  const lastRow = Math.max(sheet.getMaxRows(), 2);
  const rows = lastRow - 1;
  const checkbox = SpreadsheetApp.newDataValidation().requireCheckbox().build();
  sheet.getRange(2, accessCol, rows, 1).setDataValidation(checkbox).setHorizontalAlignment("center");
  sheet.setColumnWidth(accessCol, 80);
  // комментарий — обычный текст: галочек здесь быть не должно (они могли «приехать» от соседней колонки при вставке)
  const commentRange = sheet.getRange(2, commentCol, rows, 1);
  commentRange.clearDataValidations();
  const cv = sheet.getLastRow() > 1 ? sheet.getRange(2, commentCol, sheet.getLastRow() - 1, 1) : null;
  if (cv) {
    const vals = cv.getValues().map(([v]) => [(v === true || v === false || /^(true|false)$/i.test(String(v).trim())) ? "" : v]);
    cv.setNumberFormat("@").setValues(vals);
  }
  commentRange.setWrap(true).setVerticalAlignment("top").setHorizontalAlignment("left");
  sheet.setColumnWidth(commentCol, 320);

  // группы: остальные колонки с названием в шапке; в ячейках галочки «входит в группу»
  const isGroup = (x, i) => i >= 4 && x && !x.startsWith("_") && i + 1 !== accessCol && i + 1 !== commentCol && i + 1 !== statusCol && i + 1 !== pinCol;
  if (!head.some(isGroup)) { sheet.getRange(1, head.length + 1, 1, 3).setNumberFormat("@").setValues([["Актёры", "Техника", "Зал"]]); head = head.concat(["Актёры", "Техника", "Зал"]); } // примеры, переименуйте как нужно
  for (let c = 5; c <= head.length; c++) {
    if (!isGroup(head[c - 1], c - 1)) continue;
    sheet.getRange(2, c, rows, 1).setDataValidation(checkbox).setHorizontalAlignment("center");
    sheet.setColumnWidth(c, 100);
  }
  styleHeader_(sheet, Math.max(head.length, 6));

  // подсветка: заявка — жёлтым, доступ снят — розовым и серым текстом (правилом, чтобы новые строки красились сами)
  const A = (n) => String.fromCharCode(64 + n);
  const whole = sheet.getRange(2, 1, rows, Math.max(head.length, 6));
  const rules = sheet.getConditionalFormatRules();
  const request = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=OR(REGEXMATCH($A' + (2 + (sheet.top || 0)) + ',"^(?i)заявка"),REGEXMATCH($C' + (2 + (sheet.top || 0)) + ',"^(?i)заявка"))').setBackground("#FFF2B3").setRanges([whole]).build();
  const off = SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied("=AND($A" + (2 + (sheet.top || 0)) + "<>\"\",$" + A(accessCol) + (2 + (sheet.top || 0)) + "=FALSE)").setBackground("#FBE0DF").setFontColor("#8A8A8A").setRanges([whole]).build();
  const pinRange = sheet.getRange(2, pinCol, rows, 1).setNumberFormat("@");
  let pinColumn = "";
  for (let col = pinCol; col > 0; col = Math.floor((col - 1) / 26)) pinColumn = A((col - 1) % 26 + 1) + pinColumn;
  const firstPinRow = 2 + (sheet.top || 0);
  const pinCell = pinColumn + firstPinRow;
  const pinAddress = "$" + pinColumn + "$" + firstPinRow + ":$" + pinColumn + "$" + (firstPinRow + rows - 1);
  const duplicate = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=AND(' + pinCell + '<>"",COUNTIF(' + pinAddress + ',' + pinCell + ')>1)')
    .setBackground("#FBE0DF").setFontColor("#A40000").setBold(true).setRanges([pinRange]).build();
  sheet.setConditionalFormatRules([duplicate, ...rules, request, off]);
  sheet.hideColumns(4);
  sheet.setColumnWidth(pinCol, 110);
  try { sheet.hideColumns(idCol); } catch (_) {}
  clearTail_(sheet, Math.max(sheet.getLastColumn(), 6));
}

/**
 * Скрытый лист «_люди»: актуальный список сотрудников с доступом (по алфавиту). Из него берутся выпадающие списки в «Расписании»,
 * поэтому в списках всегда все сотрудники и только они. Обновляется при любой правке «Сотрудников».
 */
function renderPeopleList_() {
  const names = store_().staffNames();
  const book = new GasBook();
  book.ensure(TABS.people, ["Сотрудники"]);
  const sh = book.sheet(TABS.people);
  const old = sh.getLastRow();
  const cur = old > 1 ? sh.getRange(2, 1, old - 1, 1).getDisplayValues().map((r) => r[0]) : [];
  if (JSON.stringify(cur) === JSON.stringify(names)) return false;
  if (old > 1) sh.getRange(2, 1, old - 1, 1).clearContent();
  if (names.length) sh.getRange(2, 1, names.length, 1).setNumberFormat("@").setValues(names.map((n) => [n]));
  return true;
}

/** Площадки без выбранного цвета получают свободный из палитры и записывают его в таблицу: цвет больше не «плавает» при добавлении новых. */
function fillVenueColors_() {
  const store = store_();
  const list = store.venueList();
  const todo = list.filter((v) => v.auto);
  todo.forEach((v) => store.book.setCell(TABS.venues, v.row, 3, v.color));
  // площадки поменялись (название или цвет): перекрашиваем столбец «Площадка» в «Расписании»
  const sig = JSON.stringify(list.map((v) => [v.name, v.hex]));
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty("VENUE_SIG") !== sig) {
    const sch = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.schedule);
    if (sch) sch.setConditionalFormatRules(scheduleRules_(sch));
    p.setProperty("VENUE_SIG", sig);
  }
  return todo.length > 0;
}

/**
 * Должности = колонки-группы в «Сотрудниках».
 *  • Переименовали группу — в «Расписании» переименуется её колонка, все назначенные люди остаются (это не новая должность).
 *  • Добавили группу — в «Расписании» появляется новая колонка справа.
 *  • Удалили группу — колонка в «Расписании» и данные в ней остаются (ничего не стираем).
 * Названия групп запоминаются в свойстве GROUP_NAMES, по ним отличается «переименовали» от «добавили».
 */
const LEGACY_ROLES_ = ["Администратор/ Капельдинер", "Гардероб/ Уборщица", "Касса", "Монтировка", "Актеры, свет, звук"]; // колонки исходной таблицы театра
function syncRoleColumns_() {
  const sheet = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.schedule);
  if (!sheet || sheet.getLastColumn() < 1) return false;
  const readHead = () => sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0].map((x) => String(x).trim());
  let head = readHead();
  if (layoutOf([head]).v !== 2) return false;
  const p = PropertiesService.getScriptProperties();
  let names = store_().groups().map((g) => g.name);
  let prev = null;
  try { prev = JSON.parse(p.getProperty("GROUP_NAMES") || "null"); } catch (e) { prev = null; }
  const indexOfName = (n) => head.findIndex((x) => x && !x.startsWith(RESTORE_MARK) && norm(x) === norm(n));
  let changed = false;
  const rename = (from, to) => {
    const i = indexOfName(from);
    if (i < 0 || indexOfName(to) >= 0) return;
    sheet.getRange(1, i + 1).setNumberFormat("@").setValue(to);
    head = readHead();
    changed = true;
  };
  if (Array.isArray(prev) && prev.length === names.length) {
    names.forEach((n, i) => { if (norm(prev[i]) !== norm(n)) rename(prev[i], n); }); // та же колонка, новое название
  } else if (!prev) {
    // первое включение: чиним уже случившийся «дубль» (группу переименовали, а в расписании остался старый столбец и добавился пустой новый)
    const history = ["Актёры", "Техника", "Зал"].map(norm);
    const nowSet = new Set(names.map(norm));
    const idxs = head.map((x, i) => i).filter((i) => head[i] && !head[i].startsWith(RESTORE_MARK) && i >= 5 && !isIdColumn(head[i]));
    const orphans = idxs.filter((i) => history.indexOf(norm(head[i])) >= 0 && !nowSet.has(norm(head[i])));
    const lastRow = Math.max(sheet.getLastRow(), 1);
    const isEmpty = (i) => lastRow < 2 || sheet.getRange(2, i + 1, lastRow - 1, 1).getDisplayValues().every(([v]) => String(v).trim() === "");
    const fresh = idxs.filter((i) => nowSet.has(norm(head[i])) && history.indexOf(norm(head[i])) < 0 && isEmpty(i));
    if (orphans.length === 1 && fresh.length === 1) {
      const to = head[fresh[0]];
      sheet.deleteColumn(fresh[0] + 1); // пустой «лишний» столбец убираем
      head = readHead();
      const from = head[orphans[0] > fresh[0] ? orphans[0] - 1 : orphans[0]];
      const i = head.findIndex((x) => x === from);
      sheet.getRange(1, i + 1).setNumberFormat("@").setValue(to); // а в старом остаются все данные, он просто получает новое название
      head = readHead();
      changed = true;
    }
  }
  if (Array.isArray(prev) && prev.length && names.length) { // убрали вид сотрудников — убираем его и в другом листе
    const inNames = (n) => names.some((x) => norm(x) === norm(n));
    const staff = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.staff);
    const staffHead = () => staff.getRange(1, 1, 1, Math.max(staff.getLastColumn(), 1)).getDisplayValues()[0].map((x) => String(x).trim());
    const goneFromStaff = prev.filter((n) => !inNames(n) && indexOfName(n) >= 0);
    if (goneFromStaff.length < prev.length) goneFromStaff.forEach((n) => { // в «Сотрудниках» колонки больше нет: в «Расписании» тоже; записи с данными сохраняются в «_удалённое»
      const i = indexOfName(n);
      if (i < 0) return;
      const last = sheet.getLastRow();
      if (last >= 2) {
        const col = sheet.getRange(2, 1, last - 1, Math.max(sheet.getLastColumn(), i + 1)).getDisplayValues();
        col.forEach((r) => { if (String(r[i]).trim() && !MONTH_ROW_RE.test(String(r[0]).trim())) { try { store_().archiveDeleted(["Колонка «" + n + "»", r[0], r[3], r[i]], "таблица"); } catch (e) { /* копия не обязательна */ } } });
      }
      sheet.deleteColumn(i + 1);
      head = readHead();
      changed = true;
    });
    let prevHead = null;
    try { prevHead = JSON.parse(p.getProperty("SCHED_HEAD") || "null"); } catch (e) { prevHead = null; }
    const wasThere = (x) => Array.isArray(prevHead) && prevHead.some((q) => norm(q) === norm(x));
    const scheduleLacks = Array.isArray(prevHead) ? names.filter((n) => prev.some((q) => norm(q) === norm(n)) && wasThere(n) && indexOfName(n) < 0) : [];
    if (scheduleLacks.length) {
      const unknown = head.map((x, i) => ({x, i})).filter((c) => c.i >= 5 && c.x && !c.x.startsWith(RESTORE_MARK) && !isIdColumn(c.x) && !inNames(c.x) && !wasThere(c.x));
      if (scheduleLacks.length === 1 && unknown.length === 1) { // в «Расписании» переименовали колонку: то же название в «Сотрудниках»
        const sh = staffHead();
        const at = sh.findIndex((x, i) => i >= 4 && norm(x) === norm(scheduleLacks[0]));
        if (at >= 0) { staff.getRange(1, at + 1).setNumberFormat("@").setValue(unknown[0].x); dropAllCaches_(); names = store_().groups().map((g) => g.name); changed = true; }
      } else if (scheduleLacks.length < names.length) { // в «Расписании» колонку убрали: в «Сотрудниках» тоже (удалённое остаётся в копиях таблицы)
        scheduleLacks.forEach((n) => {
          const sh = staffHead();
          const at = sh.findIndex((x, i) => i >= 4 && norm(x) === norm(n));
          if (at >= 0) { staff.deleteColumn(at + 1); changed = true; }
        });
        dropAllCaches_();
        names = store_().groups().map((g) => g.name);
      }
    }
  }
  { // новую колонку вписали в «Расписании» (в «Сотрудниках» такой группы нет): заводим группу и там. Если в обоих листах одновременно вписали разное — остаются оба вида в обоих листах
    let prevHead = null;
    try { prevHead = JSON.parse(p.getProperty("SCHED_HEAD") || "null"); } catch (e) { prevHead = null; }
    if (Array.isArray(prevHead) && Array.isArray(prev)) {
      const seenBefore = (x) => prevHead.some((q) => norm(q) === norm(x));
      const known = (x) => names.some((q) => norm(q) === norm(x));
      const fresh = head.filter((x, i) => i >= 5 && x && !x.startsWith(RESTORE_MARK) && !isIdColumn(x) && !known(x) && !seenBefore(x));
      if (fresh.length) {
        const staff = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.staff);
        let sh = staff.getRange(1, 1, 1, Math.max(staff.getLastColumn(), 1)).getDisplayValues()[0].map((x) => String(x).trim());
        fresh.forEach((n) => {
          if (sh.some((x, i) => i >= 4 && norm(x) === norm(n))) return;
          let at = 0;
          sh.forEach((x, i) => { if (x) at = i + 1; });
          staff.getRange(1, at + 1).setNumberFormat("@").setValue(n);
          sh = staff.getRange(1, 1, 1, Math.max(staff.getLastColumn(), 1)).getDisplayValues()[0].map((x) => String(x).trim());
          changed = true;
        });
        dropAllCaches_();
        names = store_().groups().map((g) => g.name);
        tidyStaff_(); // галочки и оформление новой колонки в «Сотрудниках»
        dropAllCaches_();
      }
    }
  }
  const have = new Set(head.filter((x) => x && !x.startsWith(RESTORE_MARK)).map((x) => norm(x)));
  const missing = names.filter((n) => !have.has(norm(n)));
  if (missing.length) {
    let at = 0;
    head.forEach((x, i) => { if (x && !x.startsWith(RESTORE_MARK)) at = i + 1; });
    const btn = head.findIndex((x) => x.startsWith(RESTORE_MARK));
    if (btn >= 0 && btn === at) sheet.getRange(1, btn + 1).clear(); // красная кнопка стояла на этом месте: ближайшая проверка поставит её правее
    sheet.getRange(1, at + 1, 1, missing.length).setNumberFormat("@").setValues([missing]);
    changed = true;
  }
  if (names.length && !p.getProperty("LEGACY_ROLES_DONE")) { // старые должности из исходной таблицы заменены группами сотрудников: пустые старые колонки убираем (с данными — не трогаем)
    p.setProperty("LEGACY_ROLES_DONE", "1");
    const legacy = new Set(LEGACY_ROLES_.map(norm));
    const lastRow = Math.max(sheet.getLastRow(), 1);
    const nowSet = new Set(names.map(norm));
    const drop = [];
    head.forEach((x, i) => {
      if (i < 5 || !x || x.startsWith(RESTORE_MARK) || isIdColumn(x) || nowSet.has(norm(x)) || !legacy.has(norm(x))) return;
      const empty = lastRow < 2 || sheet.getRange(2, i + 1, lastRow - 1, 1).getDisplayValues().every((r) => String(r[0]).trim() === "");
      if (empty) drop.push(i); else diag_("Старая должность «" + x + "» оставлена: в ней есть данные");
    });
    drop.sort((a, b) => b - a).forEach((i) => sheet.deleteColumn(i + 1));
    if (drop.length) { head = readHead(); changed = true; diag_("Убраны пустые старые должности: " + drop.length); }
  }
  { // пустые колонки без названия в конце таблицы (остались после удаления вида сотрудников) убираем
    let h2 = readHead();
    const lastRow2 = Math.max(sheet.getLastRow(), 1);
    for (let i = h2.length - 1; i >= 5; i--) {
      if (h2[i] !== "") break;
      const empty = lastRow2 < 2 || sheet.getRange(2, i + 1, lastRow2 - 1, 1).getDisplayValues().every((r) => String(r[0]).trim() === "");
      if (!empty) break;
      sheet.deleteColumn(i + 1);
      changed = true;
    }
  }
  p.setProperty("GROUP_NAMES", JSON.stringify(names));
  try { p.setProperty("SCHED_HEAD", JSON.stringify(readHead())); } catch (e) { /* не обязательно */ }
  if (!changed) return false;
  styleSchedule_(sheet);
  dropAllCaches_();
  bumpRev_();
  return true;
}

/**
 * Служебная колонка «ID» (скрытая) в «Расписании»: у каждого события свой короткий номер, по нему находятся комментарии, файлы и тип «Собрание».
 * Добавляется справа сама; строкам без номера (например, вписанным руками) номера выдаются при ближайшей проверке.
 */
function ensureEventIds_() {
  const sheet = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.schedule);
  if (!sheet || sheet.getLastColumn() < 1) return false;
  const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0].map((x) => String(x).trim());
  if (layoutOf([head]).v !== 2) return false;
  let changed = false;
  if (!head.some((x) => isIdColumn(x))) {
    let at = 0;
    head.forEach((x, i) => { if (x && !x.startsWith(RESTORE_MARK)) at = i + 1; });
    const btn = head.findIndex((x) => x.startsWith(RESTORE_MARK));
    if (btn >= 0 && btn === at) sheet.getRange(1, btn + 1).clear();
    sheet.getRange(1, at + 1).setNumberFormat("@").setValue("ID");
    styleHeaderRange_(sheet.getRange(1, at + 1));
    sheet.setColumnWidth(at + 1, 80);
    sheet.hideColumns(at + 1);
    dropAllCaches_();
    changed = true;
  }
  const book = new GasBook();
  const table = book.get(TABS.schedule);
  const col = rowColumns(table).findIndex((c) => isIdColumn(c));
  if (col < 0) return changed;
  const vcol = col + layoutOf(table).roleStart + 1; // номер колонки в «каноническом» виде (учитывает переставленные колонки)
  const events = parseEvents(table, todayIso(Date.now()));
  const used = new Set(events.map((e) => e.id).filter(Boolean));
  events.filter((e) => !e.id).forEach((e) => {
    let id;
    do { id = Utilities.getUuid().replace(/-/g, "").slice(0, 8); } while (used.has(id));
    used.add(id);
    book.setCell(TABS.schedule, e.row, vcol, id);
    changed = true;
  });
  if (changed) { dropAllCaches_(); bumpRev_(); }
  return changed;
}

/** Колонки с людьми в «Расписании» (всё правее «Площадки») — выпадающие списки сотрудников. Вписать другое можно, но клетка получит отметку. */
function applyPeopleValidation_(sheet) {
  const people = sheet.getParent().getSheetByName(TABS.people);
  if (!people || sheet.getLastColumn() < 1) return;
  const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
  if (layoutOf([head]).v !== 2) return;
  const plan = columnPlan("schedule", head);
  if (!plan) return;
  const rule = SpreadsheetApp.newDataValidation().requireValueInRange(people.getRange("A2:A1000"), true).setAllowInvalid(true).build();
  const rows = Math.max(sheet.getMaxRows() - 1, 1);
  const columns = plan.perm.slice(5).filter((col) => !isIdColumn(head[col]));
  const count = sheet.getLastRow() - 1;
  const values = count > 0 ? sheet.getRange(2, 1, count, head.length).getDisplayValues() : [];
  const known = new Set(store_().staffNames().map(norm));
  for (const col of columns) {
    sheet.getRange(2, col + 1, rows, 1).setDataValidation(rule);
    values.forEach((row, i) => {
      const names = String(row[col] || "").split(/[/;,\n]+/).map((part) => part.trim()).filter(Boolean);
      if (names.length < 2) return;
      const missing = names.filter((name) => !known.has(norm(name)));
      const cell = sheet.getRange(i + 2, col + 1);
      if (missing.length) {
        cell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInRange(people.getRange("A2:A1000"), true)
          .setAllowInvalid(true).setHelpText("Проверьте имена по листу «Сотрудники»: " + missing.join(", ")).build());
      } else {
        cell.clearDataValidations();
      }
    });
  }
  return true;
}

/**
 * Таблица занятости (справа на листе «Площадки») обновляется сразу после правки из приложения, а не ждёт минутного таймера.
 * Если только что уже рисовали (пачка правок подряд), остальное доделает таймер: отмечаем флагом «occ_dirty».
 */
function occupancyNow_() {
  const p = PropertiesService.getScriptProperties();
  p.setProperty("occ_dirty", "1");
  if (Date.now() - Number(p.getProperty("occ_last") || 0) < 8000) return;
  p.setProperty("occ_last", String(Date.now()));
  try { fillVenueColors_(); renderOccupancy_(); p.deleteProperty("occ_dirty"); }
  catch (err) { diag_("Занятость: ОШИБКА — " + String(err && err.message ? err.message : err)); }
}

const OCC_COL_ = 4; // таблица занятости лежит в листе «Площадки» правее названий: колонки D–H
const OCC_HEAD_ = ["Дата", "Время", "Площадка", "Событие", "Пересечение"];

/**
 * Занятость площадок по месяцам и по времени: справа от списка площадок. Текущий и будущие месяцы сверху, прошедшие внизу (серым).
 * Строки с пересечением по времени подсвечены. Обновляется само при любой правке расписания.
 */
function renderOccupancy_() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  const sheet = tabSheet_(ss, TABS.venues);
  if (!sheet) return;
  const today = todayIso(Date.now());
  const book = new GasBook();
  const table = book.get(TABS.schedule);
  const metaMap = store_().metaMap();
  const rows = occupancyRows(parseEvents(table, today), today, (e) => Boolean(e.id && metaMap[e.id] && metaMap[e.id].kind === "meeting"));
  const hexOf = {};
  store_().venueList().forEach((v) => { hexOf[norm(v.name)] = v.hex; });
  const width = OCC_HEAD_.length;
  const total = Math.max(sheet.getMaxRows(), rows.length + 2);
  if (sheet.getMaxRows() < rows.length + 1) sheet.insertRowsAfter(sheet.getMaxRows(), rows.length + 1 - sheet.getMaxRows());
  const area = sheet.getRange(1, OCC_COL_, Math.max(sheet.getMaxRows(), 2), width);
  area.breakApart();
  area.clear();
  sheet.getRange(1, OCC_COL_, 1, width).setNumberFormat("@").setValues([OCC_HEAD_]);
  styleHeaderRange_(sheet.getRange(1, OCC_COL_, 1, width));
  [90, 120, 170, 260, 220].forEach((w, i) => sheet.setColumnWidth(OCC_COL_ + i, w));
  if (!rows.length) {
    sheet.getRange(2, OCC_COL_, 1, width).setNumberFormat("@").setValues([["Событий с площадкой пока нет", "", "", "", ""]]);
    return;
  }
  const values = rows.map((r) => (r.kind === "month" ? [r.title, "", "", "", ""] : [r.date, r.time, r.venue, (r.meeting ? "📋 " : "") + r.title, r.clash ? "⚠ " + r.clash : ""]));
  sheet.getRange(2, OCC_COL_, values.length, width).setNumberFormat("@").setValues(values).setWrap(true).setVerticalAlignment("middle").setFontColor(C.navy);
  rows.forEach((r, i) => {
    const line = sheet.getRange(2 + i, OCC_COL_, 1, width);
    if (r.kind === "month") {
      line.merge().setBackground(r.past ? "#6B7F9E" : C.navy).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center").setFontSize(12);
      sheet.setRowHeight(2 + i, 30);
    } else {
      if (r.clash) line.setBackground("#FBE0DF");
      else if (r.meeting) line.setBackground("#FFF1C2"); // собрание выделено золотистым
      else if (r.past) line.setFontColor("#8A8A8A");
      const hex = hexOf[norm(r.venue)];
      if (hex) sheet.getRange(2 + i, OCC_COL_ + 2).setBackground(hex).setFontColor(C.white).setFontWeight("bold"); // цвет площадки
    }
  });
}

/**
 * Лист «Отчёты»: каждый отчёт — отдельный блок одного размера (REPORT_HEIGHT строк, 7 колонок). Новый встаёт на самый верх,
 * на нём красная метка «ПОСЛЕДНИЙ»; прежние сдвигаются вниз. Хранится последние REPORT_KEEP_ отчётов.
 */
const REPORT_KEEP_ = 15;
const REPORT_WIDTHS_ = [130, 110, 160, 250, 130, 90, 330];
function saveReport_(report, by) {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  let sheet = ss.getSheetByName(TABS.reports);
  if (report.kind === "plays") {
    const name = "Отчёты по спектаклям";
    const matrix = ss.getSheetByName(name) || ss.insertSheet(name);
    const width = report.columns.length;
    const data = [report.columns, ...report.rows, report.total];
    if (width > matrix.getMaxColumns()) matrix.insertColumnsAfter(matrix.getMaxColumns(), width - matrix.getMaxColumns());
    matrix.insertRowsBefore(1, data.length + 2);
    matrix.getRange(1, 1).setValue("Спектакли · " + periodText(report)).setFontWeight("bold");
    matrix.getRange(2, 1, data.length, width).setValues(data.map((row, i) =>
      row.map((cell, j) => i && j && /^\d+$/.test(cell) ? Number(cell) : cell)));
    styleHeaderRange_(matrix.getRange(2, 1, 1, width));
    matrix.getRange(2, 1, 1, width).setWrap(true);
    matrix.autoResizeRows(2, 1);
    matrix.getRange(data.length + 1, 1, 1, width).setBackground(C.light).setFontWeight("bold");
    matrix.setColumnWidth(1, 190);
    matrix.setFrozenColumns(1);
    return {sheetName: name, rows: report.rows.length, url: "https://docs.google.com/spreadsheets/d/" + prop_("SHEET_ID") + "/edit#gid=" + matrix.getSheetId()};
  }
  if (!sheet) {
    sheet = ss.insertSheet(TABS.reports);
    REPORT_WIDTHS_.forEach((w, i) => sheet.setColumnWidth(i + 1, w));
    sheet.setHiddenGridlines(true);
  }
  const p = PropertiesService.getScriptProperties();
  const number = Number(p.getProperty("REPORT_NO") || "0") + 1;
  p.setProperty("REPORT_NO", String(number));
  const H = REPORT_HEIGHT, W = REPORT_WIDTH;
  const when = Utilities.formatDate(new Date(), "Europe/Moscow", "dd.MM.yyyy HH:mm");
  const block = reportBlock(report, number, {when, by: by || ""});
  sheet.insertRowsBefore(1, H);
  const area = sheet.getRange(1, 1, H, W);
  area.breakApart();
  area.clear();
  if (sheet.getLastRow() > H) sheet.getRange(H + 1, W).setValue(""); // у прежнего отчёта метка «последний» снимается
  area.setNumberFormat("@").setValues(block.rows).setFontColor(C.navy).setVerticalAlignment("middle").setFontFamily("Arial");
  sheet.getRange(1, 1, 1, W - 1).merge().setBackground(C.navy).setFontColor(C.white).setFontWeight("bold").setFontSize(14);
  sheet.getRange(1, W).setValue("● ПОСЛЕДНИЙ").setBackground(C.coral).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center");
  sheet.getRange(2, 1, 1, W).merge().setBackground(C.light);
  sheet.getRange(3, 1, 1, W).merge().setBackground(C.cream).setFontWeight("bold");
  styleHeaderRange_(sheet.getRange(4, 1, 1, W));
  const first = REPORT_HEAD + 1, last = REPORT_HEAD + REPORT_CAP;
  sheet.getRange(first, 1, REPORT_CAP, W).setWrap(true).setBackground(C.white);
  for (let i = 1; i < REPORT_CAP; i += 2) sheet.getRange(first + i, 1, 1, W).setBackground("#F1F8FC");
  sheet.getRange(4, 1, REPORT_CAP + 2, W).setBorder(true, true, true, true, true, true, "#B7CDE0", SpreadsheetApp.BorderStyle.SOLID);
  sheet.getRange(last + 1, 1, 1, W).setBackground(C.light).setFontWeight("bold");
  sheet.getRange(last + 2, 1, 1, W).merge().setFontColor(C.coral).setFontSize(9).setWrap(true);
  sheet.setRowHeight(1, 34); sheet.setRowHeight(2, 24); sheet.setRowHeight(3, 28); sheet.setRowHeight(4, 30);
  for (let r = first; r <= last; r++) sheet.setRowHeight(r, 34);
  sheet.setRowHeight(last + 1, 28); sheet.setRowHeight(last + 2, 24);
  for (let r = last + 3; r <= H; r++) sheet.setRowHeight(r, 21);
  const keep = REPORT_KEEP_ * H;
  if (sheet.getMaxRows() > keep) sheet.deleteRows(keep + 1, sheet.getMaxRows() - keep);
  return {number, rows: block.shown, url: "https://docs.google.com/spreadsheets/d/" + prop_("SHEET_ID") + "/edit#gid=" + sheet.getSheetId()};
}

// ---------- копии и архив: ничего не теряется ----------
// Раз в сутки (после 4 утра по Москве): 1) копии главных листов (скрытые «_копия ДД.ММ …»; хранятся только
// 5 последних дат, остальные удаляются); 2) события старше года переезжают в лист «Архив» и остаются там навсегда
// (отчёты читают и его). В архив переносим только после того, как копия успешно сделана.
const BACKUP_TABS_ = [[TABS.schedule, "Расписание"], [TABS.staff, "Сотрудники"], [TABS.venues, "Площадки"], [TABS.meta, "События"], [TABS.comments, "Комментарии"]]; // фото (лист «_фото») в копии не входят: они тяжёлые, их защищает история версий Google
const BACKUP_KEEP_ = 5; // сколько последних копий (дат) хранить; более старые удаляются при каждом ночном запуске

function backupNow_() {
  const ss = SpreadsheetApp.openById(prop_("SHEET_ID"));
  const today = todayIso(Date.now());
  const day = today.slice(8, 10) + "." + today.slice(5, 7);
  let made = 0;
  BACKUP_TABS_.forEach((pair) => {
    const src = ss.getSheetByName(pair[0]);
    if (!src) return;
    const name = "_копия " + day + " " + pair[1];
    const old = ss.getSheetByName(name);
    if (old) ss.deleteSheet(old); // сегодняшняя копия обновляется
    const copy = src.copyTo(ss);
    copy.setName(name);
    try { copy.hideSheet(); } catch (e) { /* останется видимой */ }
    made++;
  });
  const t0 = Date.parse(today);
  const stamps = {}; // "ДД.ММ" -> сколько дней назад
  ss.getSheets().forEach((sh) => {
    const m = /^_копия (\d{2})\.(\d{2}) /.exec(sh.getName());
    if (!m) return;
    let at = Date.UTC(+today.slice(0, 4), +m[2] - 1, +m[1]);
    if (at > t0) at = Date.UTC(+today.slice(0, 4) - 1, +m[2] - 1, +m[1]); // дата «в будущем» — значит, это прошлый год
    stamps[m[1] + "." + m[2]] = (t0 - at) / 864e5;
  });
  const keep = new Set(Object.keys(stamps).sort((a, b) => stamps[a] - stamps[b]).slice(0, BACKUP_KEEP_));
  ss.getSheets().forEach((sh) => {
    const m = /^_копия (\d{2})\.(\d{2}) /.exec(sh.getName());
    if (m && !keep.has(m[1] + "." + m[2])) ss.deleteSheet(sh);
  });
  return made;
}

/** События старше года -> лист «Архив» (дописываются, ничего не стирается); из «Расписания» убираются только после проверки. */
function archiveOld_() {
  const st = store_();
  const today = todayIso(Date.now());
  const table = st.book.get(TABS.schedule);
  if (layoutOf(table).v !== 2) return 0;
  const cutoff = archiveCutoff(today, 12);
  const old = parseEvents(table, today).filter((e) => (e.dateEnd || e.date) < cutoff);
  if (!old.length) return 0;
  const metaMap = st.metaMap();
  const before = st.archiveRows().length;
  st.appendArchive(old.map((e) => archiveLine(e, Boolean(e.id && metaMap[e.id] && metaMap[e.id].kind === "meeting"))));
  const arch = SpreadsheetApp.openById(prop_("SHEET_ID")).getSheetByName(TABS.archive);
  if (arch) { styleHeader_(arch, 8); [100, 70, 70, 260, 150, 90, 380, 90].forEach((w, i) => arch.setColumnWidth(i + 1, w)); arch.setFrozenRows(1); }
  if (st.archiveRows().length < before + old.length) throw new Error("в архив записалось меньше событий, чем нужно; в расписании всё оставлено как есть");
  const sheet = tabSheet_(SpreadsheetApp.openById(prop_("SHEET_ID")), TABS.schedule);
  old.map((e) => e.row).sort((a, b) => b - a).forEach((r) => sheet.deleteRow(r));
  dropAllCaches_();
  rebuildMonths_(sheet); // шапки ушедших месяцев убираем
  styleSchedule_(sheet);
  dropAllCaches_();
  bumpRev_();
  return old.length;
}

function maintainDaily_(force) {
  const p = PropertiesService.getScriptProperties();
  const today = todayIso(Date.now());
  const hour = new Date(Date.now() + TZ_OFFSET_H * 3600e3).getUTCHours();
  if (!force && (hour < 4 || p.getProperty("MAINT_DAY") === today)) return;
  p.setProperty("MAINT_DAY", today); // отмечаем сразу: при сбое не повторяем каждую минуту
  let made;
  try { made = backupNow_(); diag_("Копии: сохранено листов — " + made); }
  catch (err) { diag_("Копии: ОШИБКА — " + String(err && err.message ? err.message : err)); return; } // без копии ничего не переносим
  try { const moved = archiveOld_(); if (moved) diag_("Архив: перенесено событий — " + moved); }
  catch (err) { diag_("Архив: ОШИБКА — " + String(err && err.message ? err.message : err)); }
}

/** Запустить вручную из редактора: сделать копии и перенести старое в архив прямо сейчас. */
function runMaintenance() { maintainDaily_(true); }

function styleHeaderRange_(range) {
  range.setBackground(C.head).setFontColor(C.white).setFontWeight("bold").setHorizontalAlignment("center").setVerticalAlignment("middle").setWrap(true);
}

function styleVenues_(sheet) {
  if (String(sheet.getRange(1, 3).getValue()).trim() === "") sheet.getRange(1, 3).setNumberFormat("@").setValue("Цвет");
  styleHeader_(sheet, 3);
  sheet.setColumnWidth(1, 220);
  sheet.setColumnWidth(2, 200);
  sheet.setColumnWidth(3, 130);
  sheet.setColumnWidth(4, 90);
  sheet.getRange(2, 1, Math.max(sheet.getMaxRows() - 1, 1), 2).setFontColor(C.navy).setVerticalAlignment("middle");
  // цвет площадки: выбирается из списка, ячейка красится в этот цвет (тот же цвет у плашек в приложении)
  const colors = sheet.getRange(2, 3, Math.max(sheet.getMaxRows() - 1, 1), 1);
  colors.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(VENUE_COLORS.map((c) => c.name), true).setAllowInvalid(false).build())
    .setHorizontalAlignment("center").setVerticalAlignment("middle").setFontWeight("bold");
  const names = sheet.getRange(2, 1, Math.max(sheet.getMaxRows() - 1, 1), 1);
  sheet.setConditionalFormatRules([].concat(
    VENUE_COLORS.map((c) => SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(c.name).setBackground(c.hex).setFontColor(inkHex_(c.hex)).setRanges([colors]).build()),
    VENUE_COLORS.map((c) => SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=AND($A' + (2 + (sheet.top || 0)) + '<>"",$C' + (2 + (sheet.top || 0)) + '="' + c.name + '")').setBackground(c.hex).setFontColor(inkHex_(c.hex)).setBold(true).setRanges([names]).build())));
}
