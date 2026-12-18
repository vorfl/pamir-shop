/**
 * PAMIR — бэкенд магазина (Google Apps Script, привязан к таблице «PAMIR — Товари»).
 *
 * ЭТАП 1: каталог.
 *   doGet(?action=catalog) → JSON с категориями и товарами.
 *   Клиенту уходят ТОЛЬКО поля из белого списка PRODUCT_COLS (колонки A–Q).
 *   Служебные колонки (конкурент, закупка, маржа, наценка, источник) не читаются вообще.
 *
 * ЭТАП 3 (в конце файла): заказы и бот.
 *   doPost({action:'order', ...}) → проверка подписи Telegram, пересчёт цен, запись в «Замовлення»,
 *   сообщение админам с кнопками. pollUpdates() раз в минуту забирает нажатия кнопок и сообщения боту.
 *
 * ЭТАП 4 (в конце файла): setup() — кнопка меню «Магазин», команды и описание бота.
 * ЭТАП 5 (в конце файла): админ-панель — заказы, товары (правка, добавление, фото), категории,
 *   настройки магазина (лист «Налаштування»).
 *
 * ЭТАП 8 (в конце файла): админы с правами, журнал действий, приветствие бота.
 * ЭТАП 8, волна 2а (в конце файла): архив товаров, удаление категорий и админов, лист «Клієнти».
 *
 * Секретов в этом файле нет. Токен бота хранится только в Script Properties.
 */

var SHEET_PRODUCTS = 'Товари';
var SHEET_CATEGORIES = 'Категорії';
var CACHE_TTL_SEC = 300;          // 5 минут
var CACHE_KEY = 'catalog_v1';
var CACHE_CHUNK = 30000;          // символов в одном куске кэша (лимит CacheService — 100 КБ на значение)

/**
 * Белый список колонок листа «Товари».
 * Ключ — имя поля, значение — начало заголовка (в нижнем регистре).
 * Колонки ищутся по названию заголовка, а не по номеру: можно добавлять и двигать колонки.
 */
var PRODUCT_COLS = {
  id:      ['id'],
  catUa:   ['категорія (ua)'],
  catRu:   ['категория (ru)'],
  nameUa:  ['назва (ua)'],
  nameRu:  ['название (ru)'],
  type:    ['тип'],
  packs:   ['фасування'],
  pKg:     ['ціна за 1 кг'],
  pUnit:   ['ціна за упаковку'],
  stock:   ['наявність'],
  photo:   ['фото'],
  photo2:  ['=фото 2'], // Волна Б2: второе фото (страница товара), необязательная колонка, только точный заголовок
  descUa:  ['опис (ua)'],
  descRu:  ['описание (ru)'],
  whPrice: ['опт: ціна', 'опт ціна'],
  whMin:   ['опт: мін. обсяг', 'опт: мін', 'опт мін'],
  whMinKg: ['опт: мін, кг'], // необязательная числовая колонка: если заполнена — главнее текста из «Опт: мін. обсяг»
  p100:    ['ціна за 100 г'],
  hidden:  ['приховати', 'прихован'],
  badge:   ['бейдж', 'мітка'],
  oldPrice: ['стара ціна'],
  qty:     ['залишок'],
  saleEnd: ['акція до', 'акция до'],
  // Этап 8: «паспорт товара», подсказка к весу и особые цены фасовок. Все колонки необязательные.
  sort:    ['сорт'],
  harvest: ['урожай'],
  origin:  ['походження'],
  fresh:   ['свіжа поставка'],
  hint:    ['підказка до ваги'],
  hintRu:  ['подсказка к весу'],
  packPrices: ['ціни фасувань', 'ціна фасування'],
  // Волна 2б: состав специй и смесей. Необязательные колонки.
  compUa:  ['склад (ua)', 'склад'],
  compRu:  ['состав (ru)', 'состав'],
  // Волна 2в: «Як їсти» и теги для подбора. Необязательные колонки.
  howUa:   ['як їсти (ua)', 'як їсти'],
  howRu:   ['как есть (ru)', 'как есть'],
  tags:    ['теги', 'тэги'],
  // Этап 9: необязательные колонки, только точный заголовок (по префиксу не ищутся).
  packG:   ['=вага упаковки, г'],
  order:   ['=порядок'],
  // Волна Б2: «Склад набору» — ID товаров через запятую; строка с ним — набор. Необязательная колонка, только точный заголовок.
  setItems: ['=склад набору']
};

/** Бейдж товара: в таблице пишется словом, витрина получает код. */
var BADGE_UA = { 'new': 'новинка', hit: 'хіт', sale: 'знижка', set: 'набір' };
function badgeCode_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  if (/^(нов|new)/.test(s)) return 'new';
  if (/^(хіт|хит|hit|топ|top)/.test(s)) return 'hit';
  if (/^(зниж|скид|акц|sale|%)/.test(s)) return 'sale';
  if (/^(наб|комплект|set)/.test(s)) return 'set';
  return '';
}

var CATEGORY_COLS = {
  code:  ['код'],
  ua:    ['категорія (ua)'],
  ru:    ['категория (ru)'],
  icon:  ['іконка'],
  order: ['порядок']
};

var SHOP_DEFAULTS = {
  PICKUP_ADDRESS_UA: 'Центральний ринок (будівля критого ринку), Харків, вул. Різдвяна, 33 (метро «Центральний ринок»)',
  PICKUP_ADDRESS_RU: 'Центральный рынок (здание крытого рынка), Харьков, ул. Рождественская, 33 (метро «Центральный рынок»)',
  PICKUP_HOURS_UA: 'Вівторок–неділя, 8:00–16:00. Понеділок — санітарний день',
  PICKUP_HOURS_RU: 'Вторник–воскресенье, 8:00–16:00. Понедельник — санитарный день'
};

/* ============================== Веб-приложение ============================== */

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || '';
  try {
    if (action === 'ping') return jsonText_(JSON.stringify({ ok: true, service: 'PAMIR' })); // проверка живости для Worker: таблицу не читает
    if (action === 'catalog') {
      // Stage9b4.gs: дольше живущий кэш, одна пересборка на всех, до минуты можно отдать прежнюю копию. Нет файла — как раньше.
      return jsonText_(typeof catalogServe_ === 'function' ? catalogServe_({ stale: true }) : getCatalogJson_());
    }
    if (action === 'reviews') return jsonText_(JSON.stringify(reviewsFor_(String(e.parameter.id || ''))));
    if (action === 'np.city') return jsonText_(JSON.stringify(npCities_(String(e.parameter.q || ''))));
    if (action === 'np.whall') return jsonText_(JSON.stringify(npWarehousesAll_(String(e.parameter.city || ''))));
    if (action === 'np.price') return jsonText_(JSON.stringify(typeof npPrice_ === 'function' ? npPrice_(String(e.parameter.city || ''), e.parameter.w, e.parameter.sum) : { ok: false, error: 'off' })); // Stage9b2.gs
    if (action === 'np.wh') return jsonText_(JSON.stringify(npWarehouses_(String(e.parameter.city || ''), String(e.parameter.q || ''), String(e.parameter.t || ''))));
    return jsonText_(JSON.stringify({ ok: true, service: 'PAMIR' }));
  } catch (err) {
    console.error('doGet: ' + safeErr_(err, true));
    return jsonText_(JSON.stringify({ ok: false, error: 'server_error' }));
  }
}

function jsonText_(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

/* ================================= Каталог ================================= */

/** Каталог строкой JSON: из кэша или заново из таблицы. */
function getCatalogJson_() {
  if (typeof catalogServe_ === 'function') return catalogServe_({}); // Stage9b4.gs; внутренним вызовам устаревшую копию не отдаём
  var cached = cacheGetLarge_(CACHE_KEY);
  if (cached) return cached;
  var json = JSON.stringify(buildCatalog_());
  cachePutLarge_(CACHE_KEY, json);
  return json;
}

/** Ближайший момент (мс), когда каталог изменится сам по часам: конец акции, «свіжа поставка», конец темы. 0 — нет. Заполняет buildCatalog_. */
var catBoundMs_ = 0;
function catBound_(ms) { if (ms > 0 && (!catBoundMs_ || ms < catBoundMs_)) catBoundMs_ = ms; }
/** Отметка этапа для необязательного замера (PERF_LOG = 1, Stage9b4.gs). Без Stage9b4.gs и без замера — ничего не делает. */
function catMark_(name) { if (typeof catPerfMark_ === 'function') catPerfMark_(name); }

/**
 * Читает таблицу и собирает объект каталога.
 * opt (необязательно, Stage9b4.gs): lite — только товары (заказ: цены и наличие по таблице); sig — готовые сигналы {o, r} вместо чтения листов
 * «Замовлення» и «Відгуки»; sigOut — сюда складываются прочитанные сигналы, чтобы их можно было сохранить в кэш.
 */
function buildCatalog_(opt) {
  opt = opt || {};
  catBoundMs_ = 0;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var categories = readCategories_(ss);
  catMark_('категорії');
  var products = readProducts_(ss, categories);
  catMark_('товари');
  if (opt.lite) return { ok: true, products: products };

  // Популярность и «разом купують» — только из настоящих заказов за последние 30 дней.
  try {
    var sig = opt.sig ? opt.sig.o : orderSignals_(ss);
    if (opt.sigOut) opt.sigOut.o = sig;
    catMark_('замовлення');
    products.forEach(function (p) {
      if (sig.n[p.id]) p.n = sig.n[p.id];
      if (sig.r[p.id]) p.r = sig.r[p.id];
    });
    var hit = weekHit_(sig.w, products);
    if (hit) hit.hw = 1;
  } catch (err) {
    console.warn('signals: ' + err);
  }

  // Отзывы: только одобренные. Средняя оценка — когда отзывов три и больше.
  try {
    var rs = opt.sig ? opt.sig.r : reviewStats_(ss);
    if (opt.sigOut) opt.sigOut.r = rs;
    catMark_('відгуки');
    products.forEach(function (p) {
      var x = rs[p.id];
      if (!x) return;
      p.rc = x.n;
      if (x.n >= REVIEW_MIN_FOR_AVG) p.ra = Math.round(x.s / x.n * 10) / 10;
    });
  } catch (err) {
    console.warn('reviews: ' + err);
  }

  var used = {};
  products.forEach(function (p) { used[p.c] = true; });
  categories = categories.filter(function (c) { return used[c.code]; });

  var shopInfo = readShop_();
  catMark_('налаштування');
  try {
    var hintInfo = shopHint_(readSettings_(), products); // подсказка в корзине: нужен список товаров, поэтому здесь, а не в readShop_
    if (hintInfo) shopInfo.hint = hintInfo;
  } catch (err) {
    console.warn('hint: ' + safeErr_(err, true));
  }
  shopInfo.ifo = 1; // бэкенд принимает ifOut («Якщо товару немає»): новая витрина показывает выбор только при этом флаге
  try {
    var synMap = typeof readSynonyms_ === 'function' ? readSynonyms_(ss) : null; // лист «Синоніми» (необязательный): нет листа или пар — поля нет
    if (synMap) shopInfo.syn = synMap;
  } catch (err) {
    console.warn('syn: ' + safeErr_(err, true));
  }
  catMark_('синоніми');
  if (shopInfo.feature) {
    var visibleIds = {};
    products.forEach(function (p) { visibleIds[p.id.toUpperCase()] = true; });
    var okIds = shopInfo.feature.ids.filter(function (x) { return visibleIds[x]; });
    shopInfo.feature.ids = okIds;
    if (okIds.length) shopInfo.feature.id = okIds[0];
  }
  if (shopInfo.ny && shopInfo.ny.ids) { // подборка «Подарунки до свят»: только существующие и видимые товары, в порядке настройки
    var realId = {};
    products.forEach(function (p) { realId[p.id.toUpperCase()] = p.id; });
    var nyOk = shopInfo.ny.ids.filter(function (x) { return realId[x]; }).map(function (x) { return realId[x]; });
    if (nyOk.length) shopInfo.ny.ids = nyOk; else delete shopInfo.ny.ids;
    if (!shopInfo.ny.snow && !shopInfo.ny.ids && !shopInfo.ny.until) delete shopInfo.ny;
  }
  var out = {
    ok: true,
    updated: new Date().toISOString(),
    shop: shopInfo,
    categories: categories,
    products: products
  };
  // Рецепты (волна 2в): лист необязательный; нет листа или показываемых рецептов — поля нет.
  try {
    // Рецепт виден, только когда его главный ингредиент (первый в колонке «Товари») есть на витрине и «є».
    var onSale = {};
    products.forEach(function (p) { if (p.a) onSale[p.id] = true; });
    var recipes = readRecipes_(ss).filter(function (rec) { return !rec.items || onSale[rec.items[0]]; });
    if (recipes.length) out.recipes = recipes;
  } catch (err) {
    console.warn('recipes: ' + err);
  }
  catMark_('рецепти');
  return out;
}

/** Версия данных для витрины: только цифры, буквы и - : _ . (до 32 знаков). Всё лишнее выбрасывается. */
function cdvClean_(v) {
  return String(v === null || v === undefined ? '' : v).replace(/[^0-9A-Za-z:_.\-]/g, '').slice(0, 32);
}

/** feature_id: один ID или список через запятую (до 5), в верхнем регистре, без повторов. */
function featureIds_(raw) {
  var out = [];
  String(raw || '').split(/[,;\s]+/).forEach(function (x) {
    x = x.trim().toUpperCase().replace(/[^A-ZА-ЯІЇЄҐ0-9-]/g, '');
    if (x && out.indexOf(x) < 0 && out.length < 5) out.push(x);
  });
  return out;
}

/** Настройки магазина для витрины: адрес, часы, способы оплаты, минимальная сумма, объявление. */
function readShop_() {
  var st = readSettings_();
  var shop = {
    address: { ua: st.address_ua, ru: st.address_ru },
    hours:   { ua: st.hours_ua,   ru: st.hours_ru },
    pay: ['cash', 'card', 'cod'].filter(function (k) { return isYes_(st['pay_' + k]); }),
    min: Math.max(0, Math.round(toNum_(st.min_order)))
  };
  // Полоска запуска (notice_text_*) главнее старого объявления; пусто в обеих парах — полоски нет.
  var nUa = st.notice_text_ua || st.notice_text_ru, nRu = st.notice_text_ru || st.notice_text_ua;
  if (!nUa) { nUa = st.notice_ua || st.notice_ru; nRu = st.notice_ru || st.notice_ua; }
  if (nUa) shop.notice = { ua: nUa, ru: nRu };
  // Подарок от суммы заказа и подарок постоянному клиенту: работают, только если в настройках заданы и число, и текст.
  var giftFrom = Math.round(toNum_(st.gift_from));
  if (giftFrom > 0 && (st.gift_text_ua || st.gift_text_ru)) {
    shop.gift = { from: giftFrom, ua: st.gift_text_ua || st.gift_text_ru, ru: st.gift_text_ru || st.gift_text_ua };
  }
  var loyalEvery = Math.round(toNum_(st.loyal_every));
  if (loyalEvery >= 2 && (st.loyal_text_ua || st.loyal_text_ru)) {
    shop.loyal = { every: loyalEvery, ua: st.loyal_text_ua || st.loyal_text_ru, ru: st.loyal_text_ru || st.loyal_text_ua };
  }
  // Блок «Наша курага» наверху каталога: товар и текст задаются в настройках.
  var fids = featureIds_(st.feature_id);
  if (fids.length) {
    // Здесь список как задан; buildCatalog_ оставит в ids только существующие и видимые товары.
    shop.feature = {
      id: fids[0],
      ids: fids,
      title: { ua: st.feature_title_ua || st.feature_title_ru, ru: st.feature_title_ru || st.feature_title_ua },
      text:  { ua: st.feature_text_ua || st.feature_text_ru,   ru: st.feature_text_ru || st.feature_text_ua }
    };
  }
  shopExtras8_(shop, st);
  var cdv = cdvClean_(st.client_data_version); // версия данных на телефонах: витрина при смене один раз очищает своё хранилище; нет значения — поля нет
  if (cdv) shop.cdv = cdv;
  return shop;
}

function readCategories_(ss) {
  var sheet = ss.getSheetByName(SHEET_CATEGORIES);
  if (!sheet) return [];
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var col = mapHeaders_(values[0], CATEGORY_COLS);
  var list = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var code = cell_(row, col.code);
    var ua = cell_(row, col.ua);
    if (!code || !ua) continue;
    list.push({
      code: code,
      ua: ua,
      ru: cell_(row, col.ru) || ua,
      icon: cell_(row, col.icon).toLowerCase(),
      _order: toNum_(col.order >= 0 ? row[col.order] : 0) || 999
    });
  }
  list.sort(function (a, b) { return a._order - b._order; });
  list.forEach(function (c) { delete c._order; });
  return list;
}

/**
 * Общая поправка разбора колонок «Товари» (читалка витрины и админ-панель): «Фото 2» не подменяет «Фото (посилання)», а «Склад набору»
 * не читается как «Склад» (состав специй) при поиске по началу заголовка. Меняет col на месте.
 */
function fixProductCols_(col, headers) {
  if (col.photo2 >= 0 && col.photo === col.photo2) {
    col.photo = -1;
    headers.forEach(function (h, i) {
      if (col.photo < 0 && i !== col.photo2 && String(h || '').replace(/\s+/g, ' ').trim().toLowerCase().indexOf('фото') === 0) col.photo = i;
    });
  }
  if (col.setItems >= 0) {
    ['compUa', 'compRu'].forEach(function (k) {
      if (col[k] !== col.setItems) return;
      var want = k === 'compUa' ? ['склад (ua)', 'склад'] : ['состав (ru)', 'состав'];
      col[k] = -1;
      headers.forEach(function (h, i) {
        var hn = String(h || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (col[k] < 0 && i !== col.setItems && want.some(function (w) { return hn === w; })) col[k] = i;
      });
    });
  }
  return col;
}

function readProducts_(ss, categories) {
  var sheet = ss.getSheetByName(SHEET_PRODUCTS);
  if (!sheet) throw new Error('Не найден лист «' + SHEET_PRODUCTS + '»');
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var col = mapHeaders_(values[0], PRODUCT_COLS);
  ['id', 'nameUa', 'type', 'stock'].forEach(function (k) {
    if (col[k] < 0) throw new Error('В листе «Товари» не найдена колонка: ' + PRODUCT_COLS[k][0]);
  });
  fixProductCols_(col, values[0]);

  var catByName = {};
  var catByCode = {};
  var setRaw = {}; // id набора → текст «Склад набору»
  categories.forEach(function (c) {
    catByName[c.ua.toLowerCase()] = c.code;
    catByName[c.ru.toLowerCase()] = c.code;
    catByCode[c.code] = true;
  });

  var products = [];
  var sortKeys = [];
  var seen = {};
  var nowMs = Date.now();
  var sheetTz = ss.getSpreadsheetTimeZone() || 'Europe/Kiev';
  var st8 = readSettings_();
  var lowPcs = Math.round(toNum_(st8.low_stock)) || LOW_STOCK_PCS;
  var freshMs = (Math.round(toNum_(st8.fresh_days)) || 0) * 24 * 3600 * 1000;
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var id = cell_(row, col.id);
    var nameUa = cell_(row, col.nameUa);
    if (!id || !nameUa || seen[id]) continue;
    seen[id] = true;
    if (isYes_(cell_(row, col.hidden))) continue; // скрыт с витрины, строка остаётся в таблице

    // Категория: по названию, иначе по префиксу ID (NUT-001 → NUT), иначе создаём на лету.
    var catUa = cell_(row, col.catUa);
    var catRu = cell_(row, col.catRu);
    var code = catByName[catUa.toLowerCase()] || catByName[catRu.toLowerCase()];
    if (!code) {
      var prefix = id.split('-')[0];
      if (catByCode[prefix]) {
        code = prefix;
      } else {
        code = catUa || prefix;
        if (!catByCode[code]) {
          categories.push({ code: code, ua: catUa || code, ru: catRu || catUa || code, icon: '' });
          catByCode[code] = true;
          if (catUa) catByName[catUa.toLowerCase()] = code;
        }
      }
    }

    var p = { id: id, c: code, ua: nameUa };
    var nameRu = cell_(row, col.nameRu);
    if (nameRu && nameRu !== nameUa) p.ru = nameRu;

    var inStock = isInStock_(cell_(row, col.stock));
    var typeRaw = cell_(row, col.type);
    var packsRaw = cell_(row, col.packs);
    var packPrices = cell_(row, col.packPrices);
    var price = priceInfo_(typeRaw, packsRaw, col.pKg >= 0 ? row[col.pKg] : '', col.pUnit >= 0 ? row[col.pUnit] : '', packPrices);
    // Бейдж и старая цена (в тех же единицах, что и цена: за 1 кг или за упаковку).
    var badge = badgeCode_(cell_(row, col.badge));
    var base = price.t === 'w' ? price.k : price.p;
    var oldP = toNum_(col.oldPrice >= 0 ? row[col.oldPrice] : '');
    // «Акція до»: скидка действует по эту дату включительно. После неё товар снова стоит по обычной (старой) цене.
    var saleEnd = col.saleEnd >= 0 ? saleEnd_(row[col.saleEnd], sheetTz) : null;
    if (saleEnd && oldP > base && base > 0 && saleEnd.end <= nowMs) {
      price = priceInfo_(typeRaw, packsRaw, oldP, oldP, packPrices);
      base = price.t === 'w' ? price.k : price.p;
      if (badge === 'sale') badge = '';
      oldP = 0;
      saleEnd = null;
    }
    if (saleEnd && oldP > base && base > 0 && saleEnd.end > nowMs) catBound_(saleEnd.end); // в этот момент цена сама вернётся к обычной
    p.t = price.t;
    if (price.t === 'w') {
      p.k = price.k;
      p.v = price.v;
    } else {
      p.p = price.p;
      if (price.pk) p.pk = price.pk;
    }
    p.a = inStock && price.ok ? 1 : 0;

    var img = normalizePhoto_(cell_(row, col.photo));
    if (img) p.img = img;
    var dUa = cell_(row, col.descUa);
    var dRu = cell_(row, col.descRu);
    if (dUa) p.dUa = dUa;
    if (dRu) p.dRu = dRu;

    // Оптовая цена и минимальный объём в общий каталог не идут: их получает только одобренный оптовик отдельным запросом.
    // Здесь лишь отметка wb — «для этого товара есть оптовая цена» (по ней витрина показывает ссылку на форму для бизнеса).
    var wh = toNum_(col.whPrice >= 0 ? row[col.whPrice] : '');
    if (wh > 0 && parseWhMin_(price.t, col.whMinKg >= 0 ? row[col.whMinKg] : '', cell_(row, col.whMin))) p.wb = 1;
    if (oldP > base && base > 0) {
      p.o = Math.round(oldP * 100) / 100;
      if (!badge) badge = 'sale';
      if (saleEnd) p.e = saleEnd.day;
    }
    if (badge) p.b = badge;
    // «Залишок» (кг для весового товара, штуки для остального): 0 — товара нет; мало — витрина покажет «Залишилось N».
    var left = col.qty >= 0 ? leftQty_(row[col.qty]) : null;
    if (left !== null) {
      if (left <= 0) p.a = 0;
      else if (left <= (price.t === 'w' ? LOW_STOCK_KG : lowPcs)) p.q = left;
    }
    // «Паспорт товара» и подсказка к весу: только то, что написано в таблице.
    var sort = cell_(row, col.sort), harvest = cell_(row, col.harvest), origin = cell_(row, col.origin);
    if (sort) p.ps = sort;
    if (harvest) p.ph = harvest;
    if (origin) p.po = origin;
    var fresh = col.fresh >= 0 ? saleEnd_(row[col.fresh], sheetTz) : null;
    if (fresh) { // моменты, когда «свіжа поставка» включается и выключается сама по часам
      if (fresh.end - 24 * 3600 * 1000 > nowMs) catBound_(fresh.end - 24 * 3600 * 1000);
      if (freshMs > 0 && fresh.end + freshMs > nowMs) catBound_(fresh.end + freshMs);
    }
    if (fresh && fresh.end - 24 * 3600 * 1000 <= nowMs) {
      p.pf = fresh.day;
      if (freshMs > 0 && nowMs - fresh.end < freshMs) p.f = 1;
    }
    var hint = cell_(row, col.hint), hintRu = cell_(row, col.hintRu);
    if (hint) p.h = hint;
    if (hintRu && hintRu !== hint) p.hr = hintRu;
    // «Склад»: только то, что написано в таблице.
    var compUa = cell_(row, col.compUa), compRu = cell_(row, col.compRu);
    if (compUa) p.cu = compUa;
    if (compRu && compRu !== compUa) p.cr = compRu;
    // «Як їсти» (1–3 строки) и теги для квиза: только то, что написано в таблице.
    var howUa = cell_(row, col.howUa), howRu = cell_(row, col.howRu);
    if (howUa) p.eu = howUa.slice(0, 400);
    if (howRu && howRu !== howUa) p.er = howRu.slice(0, 400);
    var tags = tagList_(cell_(row, col.tags));
    if (tags.length) p.tg = tags;
    // «Фото 2» (необязательная колонка): только http(s)-ссылка; иначе поля нет.
    var img2 = col.photo2 >= 0 ? cell_(row, col.photo2) : '';
    if (/^https?:\/\/\S+$/i.test(img2)) p.i2 = img2;
    // «Вага упаковки, г» (необязательная колонка): целое 1–5000; пусто или мусор — поля нет.
    var pw = col.packG >= 0 ? packGrams_(row[col.packG]) : 0;
    if (pw) p.pw = pw;
    if (col.order >= 0) sortKeys.push(orderKey_(row[col.order]));
    var setText = col.setItems >= 0 ? cell_(row, col.setItems) : '';
    if (setText) setRaw[id] = setText;
    products.push(p);
  }
  applySets_(products, setRaw);
  if (col.order >= 0) products = applyOrder_(products, sortKeys);
  return products;
}

/** Цена одной единицы товара для суммы «окремо» и подсказки: упаковка/штука, либо вагова с единственной фасовкой. Иначе 0 (неоднозначно). */
function unitPrice_(p) {
  if (!p || !p.a) return 0;
  if (p.t === 'w') return p.v && p.v.length === 1 && p.v[0][1] > 0 ? p.v[0][1] : 0;
  return p.p > 0 ? p.p : 0;
}

/**
 * Цена одной упаковки (баночки) для «окремо»: «Ціна за упаковку» товара типа «упаковка» / «шт» (p, как при заказе).
 * Весовой товар (цена за кг, фасовки) цены упаковки не имеет: 0 — сумму «окремо» не показываем.
 */
function packPrice_(p) {
  if (!p || !p.a || p.t === 'w') return 0;
  return p.p > 0 ? p.p : 0;
}

/**
 * Наборы («Склад набору»). Набор недоступен (a = 0, поэтому и заказ с ним отклоняется как «немає»), если состав пуст,
 * в нём есть товар, которого нет в таблице / скрыт / «немає», сам набор или другой набор.
 * ks — ID состава; kp — сумма текущих цен состава, только если она надёжна и строго больше цены набора.
 */
function applySets_(products, setRaw) {
  var ids = Object.keys(setRaw);
  if (!ids.length) return;
  var byUp = {}, isSet = {};
  products.forEach(function (p) { byUp[p.id.toUpperCase()] = p; });
  ids.forEach(function (id) { isSet[id.toUpperCase()] = true; });
  products.forEach(function (p) {
    if (setRaw[p.id] === undefined) return;
    var list = idList_(setRaw[p.id], 20);
    var me = p.id.toUpperCase();
    var ok = list.length > 0, sum = 0, sumOk = true;
    var ks = [];
    list.forEach(function (u) {
      var c = byUp[u];
      ks.push(c ? c.id : u);
      if (!c || !c.a || u === me || isSet[u]) { ok = false; return; }
      var up = packPrice_(c);
      if (up > 0) sum += up; else sumOk = false;
    });
    if (ks.length) p.ks = ks;
    if (!ok) { p.a = 0; return; }
    var own = unitPrice_(p);
    if (sumOk && own > 0 && sum > own) p.kp = sum; // «Окремо»: сумма цен одной упаковки каждого товара состава
  });
}

/** Состав набора под строкой заказа: «\n   · название» на каждый товар (по таблице). Не набор — пустая строка. */
function setLines_(p, byId) {
  if (!p || !p.ks || !p.ks.length) return '';
  var out = '';
  p.ks.forEach(function (cid) {
    var c = byId[cid];
    if (c) out += '\n   · ' + String(c.ua).replace(/\s+/g, ' ').replace(/;\s/g, ', ').trim();
  });
  return out;
}

/** Подсказка в корзине: настройки hint_*; товар hint_id должен быть на витрине и в наличии, цена однозначна. */
function shopHint_(st, products) {
  var tag = tagList_(st.hint_tag)[0] || '';
  var id = String(st.hint_id || '').trim().toUpperCase();
  var ua = String(st.hint_text_ua || '').trim(), ru = String(st.hint_text_ru || '').trim();
  if (!tag || !id || !ua || !ru) return null;
  var p = null;
  products.forEach(function (x) { if (!p && x.id.toUpperCase() === id) p = x; });
  var price = unitPrice_(p);
  if (!p || !p.a || !(price > 0)) return null;
  var money = String(price).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₴'; // «1 250 ₴» с неразрывными пробелами, как на витрине
  function fill(t) { return t.replace(/\{(ціна|цена|цiна)\}/gi, money).slice(0, 200); }
  return { tag: tag, id: p.id, ua: fill(ua), ru: fill(ru) };
}

/** «Вага упаковки, г»: целое число 1…5000, иначе 0. */
function packGrams_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim().replace(/\s/g, '');
  if (!/^\d{1,4}$/.test(s)) return 0;
  var n = parseInt(s, 10);
  return n >= 1 && n <= 5000 ? n : 0;
}

/** «Порядок»: число или null (нет значения). */
function orderKey_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim().replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return parseFloat(s);
}

/**
 * Товары одной категории переставляются между собой по «Порядку» (без значения — после, в прежнем порядке),
 * занимая те же места в общем списке; остальные товары не сдвигаются.
 */
function applyOrder_(products, keys) {
  var slots = {};
  products.forEach(function (p, i) { (slots[p.c] || (slots[p.c] = [])).push(i); });
  var out = products.slice();
  Object.keys(slots).forEach(function (c) {
    var idx = slots[c];
    var sorted = idx.slice().sort(function (a, b) {
      var ka = keys[a], kb = keys[b];
      if (ka === null && kb === null) return a - b;
      if (ka === null) return 1;
      if (kb === null) return -1;
      return ka - kb || a - b;
    });
    idx.forEach(function (pos, n) { out[pos] = products[sorted[n]]; });
  });
  return out;
}

var LOW_STOCK_PCS = 5;   // «Залишилось N шт» показываем, когда осталось не больше
var LOW_STOCK_KG = 2;    // то же для весового товара, кг
var SIGNAL_DAYS = 30;
var SIGNAL_STATUSES = ['підтверджено', 'відправлено', 'виконано']; // только такие заказы считаются в сигналах популярности

/** Значение колонки «Залишок»: число или null, если ячейка пустая. */
function leftQty_(v) {
  if (v === '' || v === null || v === undefined) return null;
  if (typeof v !== 'number' && !/\d/.test(String(v))) return null;
  return Math.round(toNum_(v) * 1000) / 1000;
}

/** «Акція до»: дата из таблицы или текст 15.11.2026 / 2026-11-15 → { day: '2026-11-15', end: мс конца этого дня }. */
function saleEnd_(v, tz) {
  var y, m, d;
  if (Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime())) {
    var parts = Utilities.formatDate(v, tz, 'yyyy-MM-dd').split('-');
    y = +parts[0]; m = +parts[1]; d = +parts[2];
  } else {
    var s = String(v === null || v === undefined ? '' : v).trim();
    var a = s.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/);
    var b = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (a) { d = +a[1]; m = +a[2]; y = +a[3]; }
    else if (b) { y = +b[1]; m = +b[2]; d = +b[3]; }
    else return null;
  }
  if (!(y > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  function two(n) { return (n < 10 ? '0' : '') + n; }
  // Конец дня по Киеву (UTC+2/+3): 22:00 UTC — с запасом до часа в пользу покупателя.
  return { day: y + '-' + two(m) + '-' + two(d), end: Date.UTC(y, m - 1, d, 22, 0, 0) };
}

/**
 * Сигналы из листа «Замовлення» за SIGNAL_DAYS дней (только подтверждённые, отправленные и выполненные; без тестовых):
 *   n[id] — в скольких заказах был товар; r[id] — с какими товарами его брали вместе (не меньше двух раз).
 */
function orderSignals_(ss) {
  var out = { n: {}, r: {}, w: {} };
  var sheet = ss.getSheetByName(SHEET_ORDERS);
  if (!sheet || sheet.getLastRow() < 2) return out;
  var col = orderCols_(sheet);
  if (col.svc < 0 || col.date < 0) return out;
  var from = Date.now() - SIGNAL_DAYS * 24 * 3600 * 1000;
  var weekFrom = Date.now() - 7 * 24 * 3600 * 1000;
  // Сначала только колонка дат: строки старше SIGNAL_DAYS целиком не читаем. Порядок строк не важен: читаются только куски, где есть
  // подходящие даты (близкие куски склеиваются, кусков не больше 6), строки идут в прежнем порядке — результат тот же, что при чтении всего листа.
  var lastRow = sheet.getLastRow();
  var dates = sheet.getRange(2, col.date + 1, lastRow - 1, 1).getValues();
  var runs = [];
  for (var di = 0; di < dates.length; di++) {
    var dv = dates[di][0];
    if (Object.prototype.toString.call(dv) !== '[object Date]' || isNaN(dv.getTime()) || dv.getTime() < from) continue;
    if (runs.length && di - runs[runs.length - 1][1] <= 40) runs[runs.length - 1][1] = di; else runs.push([di, di]);
  }
  if (!runs.length) return out;
  if (runs.length > 6) runs = [[runs[0][0], runs[runs.length - 1][1]]];
  var width = sheet.getLastColumn();
  var values = [];
  runs.forEach(function (run) { values = values.concat(sheet.getRange(2 + run[0], 1, run[1] - run[0] + 1, width).getValues()); });
  var pairs = {};
  values.forEach(function (row) {
    var date = row[col.date];
    if (Object.prototype.toString.call(date) !== '[object Date]' || isNaN(date.getTime()) || date.getTime() < from) return;
    var status = cell_(row, col.status);
    // Выпуск «по итогам аудита»: сигналы («Хіт тижня», «Популярне», «Разом купують») считаются только по подтверждённым заказам,
    // чтобы неподтверждённые и фальшивые заказы не двигали витрину.
    if (cell_(row, col.source).indexOf('test') >= 0 || SIGNAL_STATUSES.indexOf(status) < 0) return;
    var ids = [];
    try {
      (JSON.parse(cell_(row, col.svc) || '{}').i || []).forEach(function (it) {
        var id = String(it[0]);
        if (ids.indexOf(id) < 0) {
          ids.push(id);
          if (date.getTime() >= weekFrom) { var w = out.w[id] || (out.w[id] = [0, 0]); w[0]++; }
        }
        if (date.getTime() >= weekFrom && out.w[id]) out.w[id][1] += Math.max(1, Number(it[2]) || 1);
      });
    } catch (err) { ids = []; }
    ids.forEach(function (a) {
      out.n[a] = (out.n[a] || 0) + 1;
      ids.forEach(function (b) {
        if (a === b) return;
        var m = pairs[a] || (pairs[a] = {});
        m[b] = (m[b] || 0) + 1;
      });
    });
  });
  Object.keys(pairs).forEach(function (a) {
    var list = Object.keys(pairs[a]).filter(function (b) { return pairs[a][b] >= 2; })
      .sort(function (x, y) { return pairs[a][y] - pairs[a][x]; }).slice(0, 4);
    if (list.length) out.r[a] = list;
  });
  return out;
}

/* ============================ Цены и фасовки ============================ */

/**
 * Единственное место, где считаются цены. Этим же кодом сервер будет
 * пересчитывать заказ (этап 3), поэтому витрина и сервер всегда совпадают.
 *
 *   вагова:        v = [[граммы, цена], ...], цена = round(цена_за_кг × граммы / 1000)
 *   упаковка / шт: p = цена за штуку, pk = подпись фасовки («500 г»)
 */
function priceInfo_(typeRaw, packsRaw, pKgRaw, pUnitRaw, packPricesRaw) {
  var type = String(typeRaw || '').trim().toLowerCase();
  if (type.indexOf('ваг') === 0) {
    var k = toNum_(pKgRaw);
    var grams = parsePacks_(packsRaw);
    var v = [];
    if (k > 0) {
      // «Ціни фасувань» (необязательная колонка): своя цена для отдельной фасовки, напр. «1 кг = 360».
      var own = packPricesRaw ? parsePackPrices_(packPricesRaw) : {};
      grams.forEach(function (g) { v.push([g, own[g] > 0 ? own[g] : weightPrice_(k, g)]); });
    }
    return { t: 'w', k: k, v: v, ok: v.length > 0 };
  }
  var p = Math.round(toNum_(pUnitRaw));
  return {
    t: type.indexOf('шт') === 0 ? 'u' : 'p',
    p: p,
    pk: String(packsRaw || '').split('/')[0].trim(),
    ok: p > 0
  };
}

function weightPrice_(pricePerKg, grams) {
  return Math.round(pricePerKg * grams / 1000);
}

/** «100 г / 250 г / 500 г / 1 кг» → [100, 250, 500, 1000] */
function parsePacks_(text) {
  var out = [];
  String(text || '').split('/').forEach(function (part) {
    var m = part.replace(/ /g, ' ').match(/([\d.,]+)\s*(кг|kg|г|g)/i);
    if (!m) return;
    var n = parseFloat(m[1].replace(',', '.'));
    if (!(n > 0)) return;
    var unit = m[2].toLowerCase();
    var g = Math.round(unit === 'кг' || unit === 'kg' ? n * 1000 : n);
    if (g > 0 && out.indexOf(g) < 0) out.push(g);
  });
  out.sort(function (a, b) { return a - b; });
  return out;
}

function isInStock_(value) {
  var s = String(value || '').trim().toLowerCase();
  return s === 'є' || s === 'e' || s === 'есть' || s === 'так' || s === 'да';
}

/* ================================ Утилиты ================================ */

/** Заголовки → номера колонок. Сначала точное совпадение, потом по началу заголовка. */
function mapHeaders_(headerRow, spec) {
  var headers = headerRow.map(function (h) {
    return String(h || '').replace(/\s+/g, ' ').trim().toLowerCase();
  });
  var map = {};
  Object.keys(spec).forEach(function (key) {
    var idx = -1;
    spec[key].forEach(function (name) {
      if (idx < 0) idx = headers.indexOf(name.charAt(0) === '=' ? name.slice(1) : name);
    });
    spec[key].forEach(function (name) {
      if (idx >= 0 || name.charAt(0) === '=') return;
      for (var i = 0; i < headers.length; i++) {
        if (headers[i].indexOf(name) === 0) { idx = i; break; }
      }
    });
    map[key] = idx;
  });
  return map;
}

function cell_(row, idx) {
  if (idx < 0 || idx >= row.length) return '';
  var v = row[idx];
  return v === null || v === undefined ? '' : String(v).trim();
}

/** 1420, «1 420», «0,5», «38 ₴» → число; пусто или мусор → 0 */
function toNum_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  var s = String(v === null || v === undefined ? '' : v)
    .replace(/[\s  ]/g, '').replace(',', '.').replace(/[^\d.\-]/g, '');
  var n = parseFloat(s);
  return isFinite(n) ? n : 0;
}

/** Ссылку Google Drive превращает в прямую ссылку на картинку. Только https. */
function normalizePhoto_(url) {
  url = String(url || '').trim();
  if (!/^https:\/\//i.test(url)) return '';
  var m = url.match(/drive\.google\.com\/file\/d\/([\w-]+)/) ||
          url.match(/drive\.google\.com\/(?:open|uc|thumbnail)\?(?:[^#]*&)?id=([\w-]+)/);
  if (m) return 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800';
  return url;
}

/* Кэш: каталог больше лимита одного значения, поэтому режем на куски. */
function cachePutLarge_(key, text, ttlSec) {
  try {
    var ttl = Math.min(ttlSec || CACHE_TTL_SEC, 21600); // потолок CacheService — 6 часов
    var n = Math.ceil(text.length / CACHE_CHUNK);
    var obj = {};
    for (var i = 0; i < n; i++) obj[key + '_' + i] = text.substr(i * CACHE_CHUNK, CACHE_CHUNK);
    obj[key + '_n'] = String(n);
    CacheService.getScriptCache().putAll(obj, ttl);
  } catch (err) {
    console.warn('cache put: ' + err);
  }
}

function cacheGetLarge_(key) {
  try {
    var cache = CacheService.getScriptCache();
    var n = parseInt(cache.get(key + '_n'), 10);
    if (!(n > 0)) return null;
    var keys = [];
    for (var i = 0; i < n; i++) keys.push(key + '_' + i);
    var got = cache.getAll(keys);
    var parts = [];
    for (var j = 0; j < n; j++) {
      if (typeof got[keys[j]] !== 'string') return null;
      parts.push(got[keys[j]]);
    }
    return parts.join('');
  } catch (err) {
    return null;
  }
}

var purgePending_ = false; // выпуск 9Б, б7.1: каталог сброшен, Worker ещё не уведомлён (purgeWorkerIfPending_ в Stage9b.gs)
/**
 * skipPurge = true — путь покупателя (заказ): Worker не уведомляется, витрина увидит остаток в течение минуты.
 * Уведомляют Worker только пункты меню и действия админ-панели (doPost вызывает purgeWorkerIfPending_ только для admin.*).
 */
function clearCatalogCache_(skipPurge) {
  if (typeof catalogMarkDirty_ === 'function') catalogMarkDirty_(); // Stage9b4.gs: отметка «каталог изменился», старая копия живёт до первой пересборки
  else CacheService.getScriptCache().remove(CACHE_KEY + '_n');
  if (!skipPurge) purgePending_ = true; // Worker узнает об этом в конце запроса (purgeWorkerIfPending_), уже вне блокировки
}

/* ====================== Меню в таблице (для удобства) ====================== */

function onOpen() {
  var ui = SpreadsheetApp.getUi();
  var menu = ui.createMenu('PAMIR')
    .addItem('Оновити каталог у магазині зараз', 'menuRefreshCatalog')
    .addItem('Перевірити каталог', 'menuCheckCatalog')
    .addItem('Оновити статистику продажів', 'menuStats')
    .addItem('Оновити опис бота', 'menuBotDescription')
    .addItem('Оновити команди бота', 'menuBotCommands')
    .addSeparator()
    .addItem('Повідомити клієнтів про появу товарів', 'menuNotifyStock')
    .addItem('Увімкнути щоденні повідомлення клієнтам', 'menuDailyOn')
    .addItem('Вимкнути щоденні повідомлення клієнтам', 'menuDailyOff')
    .addSeparator()
    .addItem('Етап 8: створити листи й колонки', 'setupStage8')
    .addItem('Етап 8.2: створити листи «Архів товарів» і «Клієнти»', 'setupWave2a')
    .addItem('Етап 8.3: створити листи й колонки (опт, розсилка, оплата)', 'setupWave2b')
    .addItem('Етап 8.4: створити лист «Рецепти» і колонки (як їсти, теги)', 'setupWave2c');
  // «Підготовка до запуску» (Launch.gs): перевірка, резервна копія, застосування.
  if (typeof launchMenu_ === 'function') menu.addSeparator().addSubMenu(launchMenu_(ui));
  if (typeof stage9Menu_ === 'function') stage9Menu_(menu); // Stage9.gs: «Етап 9: застосувати дані запуску»
  if (typeof stage9bMenu_ === 'function') stage9bMenu_(menu); // Stage9b.gs: «Етап 9Б: створити колонки»
  if (typeof stage9b2Menu_ === 'function') stage9b2Menu_(menu); // Stage9b2.gs: «Етап 9Б2: записати другі фото»
  if (typeof stage9b4Menu_ === 'function') stage9b4Menu_(menu); // Stage9b4.gs: «Службове: перевстановити / перевірити webhook»
  if (typeof stage9b6Menu_ === 'function') stage9b6Menu_(menu); // Stage9b6.gs: «Налаштування: додати текст про комісію накладеного платежу»
  if (typeof stage9b5Menu_ === 'function') stage9b5Menu_(menu); // Stage9b5.gs: «Швидке оформлення замовлень»
  menu.addToUi();
}

/**
 * Пункт меню PAMIR → «Оновити опис бота»: короткое и полное описание бота из настроек bot_*,
 * для украинского (без language_code) и русского. В окне — только «готово / не вдалося» по каждому из 4 вызовов.
 */
function menuBotDescription() {
  var ui = SpreadsheetApp.getUi();
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) { ui.alert('Не задано BOT_TOKEN у властивостях скрипта.'); return; }
  var st = readSettings_();
  var jobs = [
    ['UA, короткий опис', 'setMyShortDescription', 'short_description', st.bot_short_ua, 120, ''],
    ['RU, короткий опис', 'setMyShortDescription', 'short_description', st.bot_short_ru, 120, 'ru'],
    ['UA, опис', 'setMyDescription', 'description', st.bot_desc_ua, 512, ''],
    ['RU, опис', 'setMyDescription', 'description', st.bot_desc_ru, 512, 'ru']
  ];
  var report = jobs.map(function (j) {
    var text = String(j[3] || '').trim();
    if (!text) return j[0] + ': пропущено (порожній текст)';
    var payload = {};
    payload[j[2]] = text.length > j[4] ? text.slice(0, j[4]) : text;
    if (j[5]) payload.language_code = j[5];
    var res = tg_(token, j[1], payload);
    return j[0] + ': ' + (res && res.ok ? 'готово' : 'не вдалося') + (text.length > j[4] ? ' (текст обрізано до ' + j[4] + ' знаків)' : '');
  });
  ui.alert('Опис бота\n\n' + report.join('\n'));
}

/** Команды, которые покупатель видит в меню чата с ботом. Команды /id здесь нет: она нужна только будущим админам и отвечает, если набрать её вручную. */
var CUSTOMER_COMMANDS_UA = [{ command: 'start', description: 'Відкрити магазин' }];
var CUSTOMER_COMMANDS_RU = [{ command: 'start', description: 'Открыть магазин' }];

/**
 * Пункт меню PAMIR → «Оновити команди бота»: заново ставит список команд для покупателей (UA и RU) — только /start.
 * Webhook, опрос, кнопку «Магазин», описание и команды админов не трогает. Повторный запуск безопасен.
 */
function menuBotCommands() {
  var ui = SpreadsheetApp.getUi();
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) { ui.alert('Не задано BOT_TOKEN у властивостях скрипта.'); return; }
  var jobs = [
    ['UA', { commands: CUSTOMER_COMMANDS_UA }],
    ['RU', { language_code: 'ru', commands: CUSTOMER_COMMANDS_RU }]
  ];
  var report = jobs.map(function (j) {
    var res = tg_(token, 'setMyCommands', j[1]);
    return j[0] + ': ' + (res && res.ok ? 'готово' : 'не вдалося');
  });
  ui.alert('Команди бота\n\n' + report.join('\n') + '\n\nПокупці бачать у меню лише /start. Щоб побачити зміну, закрийте й знову відкрийте чат із ботом.');
}

/** Сбрасывает кэш: изменения в таблице видны в магазине сразу, а не через 5 минут. */
function menuRefreshCatalog() {
  clearCatalogCache_();
  var cat;
  if (typeof catalogRebuild_ === 'function') cat = catalogRebuild_(); // Stage9b4.gs: свежая сборка, в том числе заказы и отзывы
  else { cat = buildCatalog_(); cachePutLarge_(CACHE_KEY, JSON.stringify(cat)); }
  if (typeof purgeWorkerIfPending_ === 'function') purgeWorkerIfPending_();
  SpreadsheetApp.getUi().alert('Каталог оновлено: ' + cat.products.length + ' товарів.');
}

/** Показывает, сколько товаров увидит клиент и у каких товаров нет цены. */
function menuCheckCatalog() {
  SpreadsheetApp.getUi().alert(checkCatalogText_());
}

function checkCatalogText_() {
  var cat = buildCatalog_();
  var available = 0;
  var noPrice = [];
  cat.products.forEach(function (p) {
    if (p.a) available++;
    var hasPrice = p.t === 'w' ? p.v.length > 0 : p.p > 0;
    if (!hasPrice) noPrice.push(p.id);
  });
  var lines = [
    'Товарів у каталозі: ' + cat.products.length,
    'Можна замовити: ' + available,
    'Сірі (немає або без ціни): ' + (cat.products.length - available),
    'Категорій: ' + cat.categories.length
  ];
  if (noPrice.length) {
    lines.push('');
    lines.push('Без ціни або фасування: ' + noPrice.slice(0, 30).join(', ') + (noPrice.length > 30 ? ' …' : ''));
  }
  var whBad = wholesaleMap_().bad;
  if (whBad.length) {
    lines.push('');
    lines.push('Оптова ціна є, а мінімальний обсяг не зрозумілий (оптова ціна не діє): ' + whBad.slice(0, 30).join(', ') + (whBad.length > 30 ? ' …' : ''));
  }
  var whHigh = whNotBelowRetail_(cat.products);
  if (whHigh.length) {
    lines.push('');
    lines.push('Оптова ціна не нижча за роздрібну (оптова ціна не діє): ' + whHigh.slice(0, 30).join(', ') + (whHigh.length > 30 ? ' …' : ''));
  }
  // ID товара, удалённого навсегда, нельзя давать новому товару: путаются статистика и «Повторити замовлення».
  var gone = deletedIdSet_();
  var reused = listProductsAdmin_().filter(function (p) { return gone[p.id]; }).map(function (p) { return p.id; });
  if (reused.length) {
    lines.push('');
    lines.push('УВАГА. Ці ID вже належали видаленим товарам — дайте товарам інші ID: ' + reused.slice(0, 30).join(', ') + (reused.length > 30 ? ' …' : ''));
  }
  return lines.join('\n');
}

/** Запустить из редактора Apps Script, чтобы проверить каталог без браузера. */
function testCatalog() {
  clearCatalogCache_();
  var json = getCatalogJson_();
  console.log(checkCatalogText_());
  console.log('Размер ответа: ' + Math.round(json.length / 1024) + ' КБ');
  console.log('Первый товар: ' + JSON.stringify(JSON.parse(json).products[0]));
}

/* ======================================================================== */
/* ЭТАП 3: заказы, уведомления админам, бот (polling)                         */
/* ======================================================================== */
/*
 * Script Properties (Настройки проекта → Свойства скрипта):
 *   BOT_TOKEN          токен бота от BotFather (только здесь, не в коде)
 *   ADMIN_CHAT_IDS     числовые chat id админов через запятую (узнать: команда /id у бота)
 *   WEBAPP_URL         адрес витрины, напр. https://vorfl.github.io/pamir-shop/webapp/
 *   ALLOW_TEST_ORDERS  1 — принимать тестовые заказы из браузера (?debug=1). Перед запуском удалить.
 */

var SHEET_ORDERS = 'Замовлення';
var ORDER_HEADERS = ['№', 'Дата/час', 'Статус', 'Telegram user id', '@username', 'Ім\'я', 'Телефон',
  'Доставка', 'Місто', 'Відділення НП', 'Оплата', 'Коментар', 'Товари', 'Сума, ₴', 'Мова', 'Джерело', 'Службове'];
var ORDER_COLS = {
  num: ['№'], date: ['дата'], status: ['статус'], uid: ['telegram user id'], username: ['@username'],
  name: ['ім\'я', 'ім’я'], phone: ['телефон'], delivery: ['доставка'], city: ['місто'], branch: ['відділення'],
  pay: ['оплата'], comment: ['коментар'], items: ['товари'], total: ['сума'], lang: ['мова'],
  source: ['=джерело'], svc: ['службове'], ttn: ['ттн'], paid: ['оплата: статус'],
  srcClient: ['=джерело клієнта'], // необязательная (выпуск 9Б); «=» — только точное совпадение, чтобы две «Джерело…» не путались
  ifOut: ['=якщо немає'] // необязательная (волна Б2): выбор клиента «Якщо товару немає»
};
/** «Якщо товару немає»: код с витрины → текст для таблицы и для админа. Сумму не меняет. */
var IFOUT_UA = { call: 'Зателефонувати', replace: 'Замінити схожим', remove: 'Прибрати із замовлення' };
/** Только свои ключи: '__proto__', 'constructor' и т. п. — не коды. */
function isIfOut_(c) { return typeof c === 'string' && Object.prototype.hasOwnProperty.call(IFOUT_UA, c); }
function ifOutCode_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim();
  var out = '';
  Object.keys(IFOUT_UA).forEach(function (k) { if (IFOUT_UA[k] === s) out = k; });
  return out;
}
function svcIfOut_(svc) {
  try { var c = String(JSON.parse(svc || '{}').io || ''); return isIfOut_(c) ? c : ''; } catch (err) { return ''; }
}
var STATUS_NEW = 'новий';
var STATUS_BY_CODE = { c: 'підтверджено', n: 'немає в наявності', s: 'відправлено', d: 'виконано' };
var PAY_UA = { cash: 'при отриманні', card: 'переказ на картку', cod: 'накладений платіж' };
var MAX_ORDERS_PER_HOUR = 5;
var MAX_TEST_ORDERS_PER_HOUR = 20;
var INIT_DATA_MAX_AGE_SEC = 24 * 3600;

function doPost(e) {
  // Вебхук Telegram (через Cloudflare Worker): ?src=tg&key=<WEBHOOK_SECRET>
  if (e && e.parameter && e.parameter.src === 'tg') return handleTelegramWebhook_(e);
  var out;
  var isAdmin = false;
  purgePending_ = false;
  logBuffer_ = []; // записи «Журнала» копятся и пишутся одним разом в конце запроса
  try {
    var text = (e && e.postData && e.postData.contents) || '';
    if (text.length > 1500000) throw new Error('body too large');
    var body = JSON.parse(text || '{}');
    isAdmin = String(body.action).indexOf('admin.') === 0;
    if (isAdmin) perfStart_(String(body.action));
    if (body.action !== 'admin.photo' && text.length > 20000) throw new Error('body too large');
    if (body.action === 'order') out = handleOrder_(body);
    else if (body.action === 'orders.my') out = handleMyOrders_(body);
    else if (body.action === 'ev') out = handleEvents_(body);
    else if (body.action === 'err') out = typeof handleErr_ === 'function' ? handleErr_(body) : { ok: true }; // нет Stage9b.gs — ошибки молча принимаем без записи; ошибки витрины: без initData, см. Stage9b.gs
    else if (body.action === 'notify') out = handleNotify_(body);
    else if (body.action === 'cart') out = handleCart_(body);
    else if (body.action === 'wh.prices') out = handleWhPrices_(body);
    else if (body.action === 'wh.apply') out = handleWhApply_(body);
    else if (body.action === 'wh.pricelist') out = handleWhPricelist_(body);
    else if (isAdmin) out = handleAdmin_(body);
    else out = { ok: false, error: 'unknown_action' };
  } catch (err) {
    console.error('doPost: ' + safeErr_(err, true));
    out = { ok: false, error: 'server_error' };
  }
  if (isAdmin) perfMark_('дія');
  flushLog_();
  if (isAdmin && typeof purgeWorkerIfPending_ === 'function') purgeWorkerIfPending_(); // уже вне блокировок; покупатель (заказ, отзыв, корзина) Worker не уведомляет
  else purgePending_ = false;
  if (isAdmin) { perfMark_('журнал'); perfEnd_(out); }
  return jsonText_(JSON.stringify(out));
}

/* ------------------------------ Приём заказа ------------------------------ */

/** Ref города НП для отпечатка и для svc.nc: только настоящий UUID при доставке на НП, иначе ''. */
function fpCityRef_(o, body) {
  return o && o.delivery === 'np' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.cityRef || '')) ? String(body.cityRef).toLowerCase() : '';
}

/** Отпечаток заказа для проверки повтора rid: HMAC от состава, суммы, доставки, оплаты, текстов, телефона имени, выбора «Якщо немає» и Ref города НП. ПДн в кэше нет. */
function orderFingerprint_(token, ownerKey, body, o) {
  var items = (Array.isArray(body.items) ? body.items : []).map(function (it) {
    return [String((it && it.id) || ''), Number(it && it.g) || 0, Math.floor(Number(it && it.q)) || 0].join('|');
  }).sort();
  var raw = JSON.stringify([ownerKey, items, Number(body.total) || 0, o.delivery, o.npType, o.city, o.branch, String(body.point || ''),
    o.pay, o.comment, clean_(body.giftNote, 120), o.phone, o.name, o.ifOut || '', fpCityRef_(o, body)]);
  var sig = Utilities.computeHmacSha256Signature(Utilities.newBlob(raw).getBytes(), Utilities.newBlob(String(token)).getBytes());
  return sig.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').slice(0, 32);
}

/** Ответ на повтор rid по записи кэша (null — записи нет). Старая запись — просто номер: ведём себя как раньше. */
function ridDupAnswer_(prev, fp, ownerKey) {
  if (!prev) return null;
  var rec = null;
  if (String(prev).charAt(0) === '{') { try { rec = JSON.parse(prev); } catch (err) { rec = null; } }
  if (!rec || !rec.f) return { ok: true, number: rec && rec.n ? rec.n : prev };
  if (rec.f === fp) return { ok: true, number: rec.n };
  var res = { ok: false, error: 'dup_changed' };
  if (rec.u && rec.u === ownerKey && rec.n) res.number = rec.n; // номер — только автору первого заказа
  return res;
}

/** Замер этапов заказа (Stage9b5.gs, только при PERF_LOG = 1): маленькая обёртка, чтобы без этого файла заказ работал как раньше. */
function ordMark_(name) { if (typeof ordPerfMark_ === 'function') ordPerfMark_(name); }

function handleOrder_(body) {
  if (typeof ordPerfStart_ === 'function') ordPerfStart_();
  try {
    return handleOrderCore_(body);
  } finally {
    if (typeof ordPerfEnd_ === 'function') ordPerfEnd_();
  }
}

function handleOrderCore_(body) {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };

  // 1. Кто заказывает: подпись Telegram или (если разрешено) тестовый заказ из браузера.
  var user = null;
  var isTest = false;
  if (body.initData) {
    user = verifyInitData_(String(body.initData), token);
    if (!user) return { ok: false, error: 'bad_auth' };
    isTest = body.test === true;
  } else {
    if (props.getProperty('ALLOW_TEST_ORDERS') !== '1') return { ok: false, error: body.test === true ? 'test_off' : 'bad_auth' };
    isTest = true;
  }
  ordMark_('sig');

  // 2. Поля формы.
  var o = {
    name: clean_(body.name, 60),
    phone: String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 16),
    delivery: body.delivery === 'np' ? 'np' : 'pickup',
    city: clean_(body.city, 60),
    branch: clean_(body.branch, 30),
    pay: PAY_UA[body.pay] ? String(body.pay) : 'cash',
    comment: clean_(body.comment, 300),
    lang: body.lang === 'ru' ? 'ru' : 'ua',
    ifOut: isIfOut_(body.ifOut) ? body.ifOut : '' // «Якщо немає»: другое значение — игнор
  };
  o.npType = o.delivery === 'np' && NP_TYPE_UA[body.npType] ? String(body.npType) : (o.delivery === 'np' ? 'branch' : '');
  if (o.npType === 'courier') o.branch = clean_(body.branch, 120);
  o.point = '';
  if (o.delivery === 'pickup') { o.city = ''; o.branch = ''; if (o.pay === 'cod') o.pay = 'cash'; }
  if (o.name.length < 2 || !/^\+\d{10,15}$/.test(o.phone) ||
      (o.delivery === 'np' && (o.city.length < 2 || !o.branch || (o.npType === 'courier' && o.branch.length < 5)))) {
    return { ok: false, error: 'bad_form' };
  }
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) return { ok: false, error: 'bad_form' };
  var shop = readShop_();
  if (shop.pay.indexOf(o.pay) < 0) return { ok: false, error: 'bad_form' };
  // Самовывоз: точка из листа «Точки» (старая витрина точку не присылает — тогда берём первую).
  if (o.delivery === 'pickup' && shop.points && shop.points.length) {
    var point = shop.points[0];
    shop.points.forEach(function (p) { if (p.id === String(body.point || '')) point = p; });
    o.point = point.ua;
  }
  ordMark_('shop');

  // 3. Повтор того же запроса (клиент не дождался ответа и нажал ещё раз) — отдаём тот же номер.
  var cache = CacheService.getScriptCache();
  var rid = String(body.rid || '').replace(/[^\w-]/g, '').slice(0, 40);
  var ownerKey = user ? String(user.id) : 't'; // автор запроса: id или признак тестового заказа
  var fp = rid ? orderFingerprint_(token, ownerKey, body, o) : '';
  if (rid) {
    var dupEarly = ridDupAnswer_(cache.get('rid_' + rid), fp, ownerKey);
    if (dupEarly) return dupEarly;
  }
  ordMark_('rid');

  // 3б. Лимит неподтверждённых заказов на одного покупателя (max_new_orders). Считается до блокировки, по хвосту листа.
  if (user && !isTest && !adminAccess_(user.id, props)) { // админам лимит не нужен: они могут оформлять заказы за покупателей по телефону
    var maxNew = ordSettingNum_('max_new_orders', 3, 50);
    if (maxNew > 0 && newOrdersOf_(String(user.id)) >= maxNew) return { ok: false, error: 'too_many_new', max: maxNew };
  }

  // 4. Цены и наличие — только по таблице. Ценам от клиента не доверяем.
  var catalog;
  if (typeof catalogServe_ === 'function') catalog = buildCatalog_({ lite: true }); // Stage9b4.gs: заказу нужны только цены и наличие по таблице; витринный кэш он не трогает
  else { catalog = buildCatalog_(); cachePutLarge_(CACHE_KEY, JSON.stringify(catalog)); } // витрина сразу увидит то же, что видел сервер
  var byId = {};
  var idUp = {};
  ordMark_('catalog');
  catalog.products.forEach(function (p) { byId[p.id] = p; idUp[p.id.toUpperCase()] = true; });
  o.src = srcLabel_(body.src, idUp, true); // источник заказа (?startapp=qr1); невалидное молча отбрасывается
  o.giftNote = shop.giftNote ? clean_(body.giftNote, 120) : ''; // подпись к подарку — только при gift_note = 1
  var lines = [];
  var compact = []; // [id, граммы, количество] — по этому «Повторить заказ» собирает корзину заново
  var total = 0;
  var bad = false;
  var picked = [];
  body.items.forEach(function (it) {
    var id = String((it && it.id) || '');
    var g = Number(it && it.g) || 0;
    var q = Math.floor(Number(it && it.q));
    var p = byId[id];
    var price = 0;
    if (p && p.a && q >= 1 && q <= 99) {
      if (p.t === 'w') p.v.forEach(function (v) { if (v[0] === g) price = v[1]; });
      else if (g === 0) price = p.p;
    }
    if (!(price > 0)) { bad = true; return; }
    picked.push({ p: p, id: id, g: g, q: q, price: price });
  });
  // Опт: статус оптовика проверяется при каждом заказе; объём считается по сумме всех фасовок одного товара.
  var whIds = [];
  if (!bad && user && isWholesaler_(user.id)) {
    var whMap = wholesaleMap_().map, whQty = {};
    picked.forEach(function (x) { whQty[x.id] = (whQty[x.id] || 0) + (x.p.t === 'w' ? x.g * x.q / 1000 : x.q); });
    picked.forEach(function (x) {
      var wp = whUsable_(x.p, whMap[x.id]) ? wholesaleUnit_(whMap[x.id], x.p.t, x.g, whQty[x.id]) : 0;
      if (wp > 0 && wp < x.price) { x.price = wp; x.wh = true; if (whIds.indexOf(x.id) < 0) whIds.push(x.id); }
    });
  }
  picked.forEach(function (x) {
    lines.push(x.p.ua + (x.p.t === 'w' ? ' ' + weightLabel_(x.g) : '') + (x.wh ? ' (опт)' : '') + ' × ' + x.q + ' = ' + x.price * x.q + ' ₴' + setLines_(x.p, byId));
    compact.push([x.id, x.g, x.q]);
    total += x.price * x.q;
  });
  if (bad || Number(body.total) !== total) return { ok: false, error: 'changed' };
  if (shop.min > 0 && total < shop.min) return { ok: false, error: 'min_order', min: shop.min };
  // Подарки: от суммы заказа (сразу) и постоянному клиенту (считаем ниже, под блокировкой).
  var gifts = [];
  if (shop.gift && total >= shop.gift.from) gifts.push(shop.gift);

  o.items = lines.join('; ');
  o.total = total;
  o.uid = user ? String(user.id) : '';
  o.username = user && user.username ? '@' + user.username : '';
  o.source = isTest ? 'miniapp test' : 'miniapp';
  o.status = STATUS_NEW;

  // 5. Запись в таблицу под блокировкой: два заказа одновременно не получат один номер.
  var rowIndex, sheet, col, svc;
  // Очередь сообщений (Stage9b5.gs, включается пунктом меню): решение берётся до блокировки — это одно чтение кэша, а не работа под замком.
  var viaQueue = typeof orderQueueOn_ === 'function' && orderQueueOn_();
  ordMark_('checks');
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  ordMark_('lockwait');
  try {
    // Повторная проверка под блокировкой: параллельный дубль мог записать заказ, пока мы ждали.
    if (rid) {
      var dupLate = ridDupAnswer_(cache.get('rid_' + rid), fp, ownerKey);
      if (dupLate) return dupLate;
    }
    // Общий поток заказов за час (orders_hour_max): при превышении заказ не принимается. Только настоящие заказы.
    var hourKey = 'oh_' + Math.floor(Date.now() / 3600000);
    var hourCount = 0;
    if (!isTest) {
      hourCount = parseInt(cache.get(hourKey), 10) || 0;
      var hourMax = ordSettingNum_('orders_hour_max', 0, 1000);
      if (hourMax > 0 && hourCount >= hourMax) return { ok: false, error: 'busy' };
    }
    // Остаток: запрошенное по товару (все фасовки вместе) не больше «Залишок». Пустой «Залишок» — без ограничения.
    var lackLeft = stockShortfall_(picked);
    if (lackLeft) return { ok: false, error: 'changed', left: lackLeft };
    var rlKey = 'rl_' + (o.uid || 'test');
    var count = parseInt(cache.get(rlKey), 10) || 0;
    if (count >= (o.uid ? MAX_ORDERS_PER_HOUR : MAX_TEST_ORDERS_PER_HOUR)) return { ok: false, error: 'rate_limit' };
    cache.put(rlKey, String(count + 1), 3600);

    sheet = ensureOrdersSheet_();
    var width = sheet.getLastColumn(); // один раз: раньше getLastColumn вызывался на каждую ячейку строки заказа
    col = orderCols_(sheet, sheet.getRange(1, 1, 1, Math.max(1, width)).getValues()[0]);
    if (shop.loyal && o.uid && !isTest) {
      var doneBefore = completedOrders_(sheet, col, o.uid);
      if ((doneBefore + 1) % shop.loyal.every === 0) gifts.push(shop.loyal);
    }
    if (shop.ref && o.uid && !isTest) { // «Пригости друга»: пробник новому клиенту и пригласившему
      o.num = nextOrderNumber_(sheet, col);
      referralGifts_(shop.ref, o, String(body.ref || ''), sheet, col).forEach(function (x) { gifts.push(x); });
    }
    o.gifts = gifts.map(function (x) { return x.ua; });
    o.giftsClient = gifts.map(function (x) { return o.lang === 'ru' ? x.ru : x.ua; });
    svc = { i: compact, sv: 2 }; // sv: 2 — остаток списывается при подтверждении (svc.tk), а не при заказе
    if (o.uid && !isTest && isFirstOrder_(sheet, col, o.uid)) { o.first = true; svc.f = 1; } // отметка «Перше замовлення» для админа
    if (o.gifts.length) svc.g = o.gifts;
    if (o.delivery === 'np' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.cityRef || ''))) svc.nc = String(body.cityRef).toLowerCase(); // Ref города из np.city (необязательно): нужен «Створити ТТН», на цену и сумму не влияет
    if (o.ifOut) svc.io = o.ifOut; // запасной путь: без колонки «Якщо немає» выбор всё равно виден админу в тексте
    if (whIds.length) { svc.w = whIds; o.wh = true; } // позиции по оптовой цене — для отметки «ОПТ» у админа
    o.num = nextOrderNumber_(sheet, col);
    // Очередь: пометка «надіслати» лежит в самой строке заказа (одна запись), поэтому строка без пометки и пометка без строки невозможны.
    if (viaQueue && col.svc >= 0 && typeof orderQueueMark_ === 'function') orderQueueMark_(svc, o, user, isTest);
    else viaQueue = false;
    var row = [];
    for (var i = 0; i < width; i++) row.push('');
    function put(key, value) { if (col[key] >= 0) row[col[key]] = value; }
    put('num', o.num); put('date', new Date()); put('status', o.status);
    put('uid', o.uid); put('username', safeCell_(o.username)); put('name', safeCell_(o.name));
    put('phone', '\'' + o.phone);
    put('delivery', safeCell_(deliveryCell_(o)));
    put('city', safeCell_(o.city)); put('branch', safeCell_(o.branch));
    put('pay', PAY_UA[o.pay]);
    put('comment', safeCell_(o.giftNote ? (o.comment ? o.comment + ' | ' : '') + 'Підпис до подарунка: ' + o.giftNote : o.comment));
    if (o.src) put('srcClient', safeCell_(o.src));
    if (o.ifOut) put('ifOut', IFOUT_UA[o.ifOut]);
    put('items', safeCell_(o.items)); put('total', o.total); put('lang', o.lang); put('source', o.source);
    put('svc', JSON.stringify(svc));
    sheet.appendRow(row);
    orderFloorBump_(o.num); // последний выданный номер запоминается под той же блокировкой: очистка листа не вернёт нумерацию к P-0001
    rowIndex = sheet.getLastRow();
    // Номер ответа повтору запоминается сразу после записи строки: даже если дальше что-то упадёт, повтор того же rid второй заказ не создаст.
    if (rid) cache.put('rid_' + rid, JSON.stringify({ n: o.num, f: fp, u: ownerKey }), 21600);
    if (o.uid) { try { clearCart_(o.uid); } catch (err) { console.warn('cart: ' + err); } }
    // «Залишок» при заказе не меняется: он списывается один раз при подтверждении (setOrderStatus_), чтобы неподтверждённый заказ не закрывал товар.
    var alertHour = false;
    if (!isTest) {
      hourCount++;
      try {
        cache.put(hourKey, String(hourCount), 3700);
        var alertAt = ordSettingNum_('orders_hour_alert', 20, 1000);
        if (alertAt > 0 && hourCount >= alertAt && !cache.get('oha_' + hourKey)) { cache.put('oha_' + hourKey, '1', 3700); alertHour = true; }
      } catch (err) { console.warn('orders hour: ' + safeErr_(err, true)); }
    }
    SpreadsheetApp.flush(); // строка заказа зафиксирована до ответа витрине
  } finally {
    lock.releaseLock();
  }
  ordMark_('locked');
  if (alertHour) { // одно сообщение владельцу в час, уже вне блокировки; сбой Telegram заказ не отменяет
    var keepActor = actor_;
    actor_ = null; // notifyOwner_ молчит о «своих» действиях админа; здесь пишет покупатель
    try {
      notifyOwner_(props, token, 'Увага: за цю годину вже ' + hourCount + ' замовлень — це незвично багато. Перевірте в таблиці «Замовлення», чи вони справжні. Замовлення поки приймаються.');
    } catch (err) { console.error('alert: ' + safeErr_(err, true)); }
    actor_ = keepActor;
  }

  if (viaQueue) {
    // Заказ записан вместе с пометкой «надіслати»: сообщения и отметку клиента отправит orderNotifyJob (Stage9b5.gs) в течение ~минуты.
    orderQueueHint_();
  } else {
    if (user && !isTest) touchClient_(user, o.lang, true, o.src); // лист «Клієнти»: язык — тот, что выбран в магазине
    ordMark_('touch');
    // 6. Уведомления сразу в запросе (очередь выключена или недоступна). Заказ уже записан: сбой Telegram не должен его отменять.
    try {
      if (typeof orderNotifySend_ === 'function') orderNotifySend_(token, props, { o: o, svc: svc, sheet: sheet, col: col, rowIndex: rowIndex, job: false });
      else orderNotifyBasic_(token, props, o, svc, sheet, col, rowIndex); // нет файла Stage9b5.gs: сообщения уходят, как до выпуска Б4
    } catch (err) {
      console.error('notify: ' + safeErr_(err, true));
    }
  }
  return { ok: true, number: o.num, gifts: o.giftsClient };
}

/** Сообщения о заказе без Stage9b5.gs (файл необязательный): по одному админу, затем клиент и реквизиты ФОП, как до выпуска Б4. */
function orderNotifyBasic_(token, props, o, svc, sheet, col, rowIndex) {
  var isTest = String(o.source).indexOf('test') >= 0;
  var sent = [];
  orderNotifyIds_(props).forEach(function (chatId) {
    var res = tg_(token, 'sendMessage', {
      chat_id: chatId, text: adminText_(o, ''), parse_mode: 'HTML',
      disable_web_page_preview: true, reply_markup: adminKeyboard_(o.num)
    });
    if (res.ok) sent.push([chatId, res.result.message_id]);
    else console.error('Не доставлено админу ' + chatId + ': ' + res.description);
  });
  if (col.svc >= 0 && sent.length) {
    svc.m = sent;
    sheet.getRange(rowIndex, col.svc + 1).setValue(JSON.stringify(svc));
  }
  if (o.uid && !isTest) {
    tg_(token, 'sendMessage', { chat_id: o.uid, text: clientText_('new', o) });
    if (o.pay === 'card') {
      try {
        var fop = fopConfig_();
        if (fop.on) {
          var fres = tg_(token, 'sendMessage', { chat_id: o.uid, text: fopRequisitesText_(o, fop), parse_mode: 'HTML', disable_web_page_preview: true });
          if (fres && fres.ok && col.svc >= 0) { svc.r = 1; sheet.getRange(rowIndex, col.svc + 1).setValue(JSON.stringify(svc)); }
        }
      } catch (err2) { console.error('fop: send failed'); }
    }
  }
}

/**
 * Первый ли это заказ клиента: до него нет настоящих (не тестовых, не отменённых) заказов.
 * Читаются только колонки «uid», а при совпадении — «статус» и «джерело»; весь лист не читается.
 */
function isFirstOrder_(sheet, col, uid) {
  var last = sheet.getLastRow();
  if (col.uid < 0 || last < 2) return true;
  var n = last - 1;
  var uids = sheet.getRange(2, col.uid + 1, n, 1).getValues();
  var hit = [];
  for (var i = 0; i < n; i++) if (String(uids[i][0]).trim() === String(uid)) hit.push(i);
  if (!hit.length) return true;
  var sts = col.status >= 0 ? sheet.getRange(2, col.status + 1, n, 1).getValues() : null;
  var srcs = col.source >= 0 ? sheet.getRange(2, col.source + 1, n, 1).getValues() : null;
  return !hit.some(function (i) {
    var st = sts ? String(sts[i][0]).trim() : '';
    var src = srcs ? String(srcs[i][0]) : '';
    return src.indexOf('test') < 0 && st !== 'скасовано' && st !== 'немає в наявності';
  });
}

/** Сколько заказов этого клиента уже выполнено (статус «виконано», без тестовых). */
function completedOrders_(sheet, col, uid) {
  if (col.uid < 0 || sheet.getLastRow() < 2) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  var n = 0;
  values.forEach(function (row) {
    if (String(row[col.uid]).trim() !== String(uid)) return;
    if (cell_(row, col.source).indexOf('test') >= 0) return;
    if (cell_(row, col.status) === 'виконано') n++;
  });
  return n;
}

/** Числовая настройка заказов из листа «Налаштування»: нет строки или не число — умолчание; границы 0..max. */
function ordSettingNum_(key, def, max) {
  var v;
  try { v = readSettings_()[key]; } catch (err) { return def; }
  v = String(v === null || v === undefined ? '' : v).trim();
  if (!/^\d{1,6}$/.test(v)) return def;
  return Math.min(max, Number(v));
}

/** Сколько заказов этого покупателя в статусе «новий» за последние 7 дней (только хвост листа, четыре узкие колонки, без тестовых). */
function newOrdersOf_(uid) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  var col = orderCols_(sheet);
  if (col.uid < 0 || col.date < 0) return 0;
  var last = sheet.getLastRow();
  var start = Math.max(2, last - ORDERS_TAIL + 1), n = last - start + 1;
  var uids = sheet.getRange(start, col.uid + 1, n, 1).getValues();
  var dates = sheet.getRange(start, col.date + 1, n, 1).getValues();
  var sts = sheet.getRange(start, col.status + 1, n, 1).getValues();
  var srcs = col.source >= 0 ? sheet.getRange(start, col.source + 1, n, 1).getValues() : null;
  var from = Date.now() - 7 * 24 * 3600 * 1000;
  var count = 0;
  for (var i = 0; i < n; i++) {
    if (String(uids[i][0]).trim() !== uid) continue;
    var d = dates[i][0];
    if (Object.prototype.toString.call(d) !== '[object Date]' || isNaN(d.getTime()) || d.getTime() < from) continue;
    if ((String(sts[i][0]).trim() || STATUS_NEW) !== STATUS_NEW) continue;
    if (srcs && String(srcs[i][0]).indexOf('test') >= 0) continue;
    count++;
  }
  return count;
}
var ORDERS_TAIL = 300;

/** Единицы остатка для строки заказа: кг для весового (граммы × количество / 1000), иначе штуки. */
function stockUnits_(g, q) { return g > 0 ? g * q / 1000 : q; }

/**
 * Остатки «Залишок» (только заполненные) по ID: читаются колонки ID и «Залишок», больше ничего. Вызывать под блокировкой.
 */
function stockLeftMap_() {
  var out = {};
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCTS);
  if (!sheet || sheet.getLastRow() < 2) return out;
  var col = productCols_(sheet);
  if (col.qty < 0 || col.id < 0) return out;
  var n = sheet.getLastRow() - 1;
  var ids = sheet.getRange(2, col.id + 1, n, 1).getValues();
  var qs = sheet.getRange(2, col.qty + 1, n, 1).getValues();
  for (var i = 0; i < n; i++) {
    var id = String(ids[i][0] === null || ids[i][0] === undefined ? '' : ids[i][0]).trim();
    var left = leftQty_(qs[i][0]);
    if (id && left !== null && !(id in out)) out[id] = left;
  }
  return out;
}

/** Запрошено больше остатка? null — всё есть; иначе { ID: остаток } только для товаров, которых не хватило. Все фасовки товара складываются. */
function stockShortfall_(picked) {
  var want = {}, ids = [];
  picked.forEach(function (x) {
    if (!(x.id in want)) { want[x.id] = 0; ids.push(x.id); }
    want[x.id] += stockUnits_(x.g, x.q);
  });
  var left = stockLeftMap_();
  var lack = null;
  ids.forEach(function (id) {
    if (!(id in left)) return;
    if (Math.round(want[id] * 1000) / 1000 > left[id] + 1e-9) { lack = lack || {}; lack[id] = left[id]; }
  });
  return lack;
}

/**
 * Уменьшает «Залишок» у заказанных товаров: кг для весовых, штуки для остальных.
 * Работает только там, где в ячейке уже стоит число. Дошло до нуля — «Наявність» становится «немає».
 */
function takeFromStock_(compact, noFlush) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCTS);
  if (!sheet) return false;
  var col = productCols_(sheet);
  if (col.qty < 0) return false;
  var values = sheet.getDataRange().getValues();
  var rowById = {};
  for (var r = 1; r < values.length; r++) rowById[cell_(values[r], col.id)] = r;
  var changed = false;
  compact.forEach(function (it) {
    var r = rowById[String(it[0])];
    if (r === undefined) return;
    var left = leftQty_(values[r][col.qty]);
    if (left === null) return;
    var g = Number(it[1]) || 0, q = Number(it[2]) || 0;
    var next = Math.max(0, Math.round((left - stockUnits_(g, q)) * 1000) / 1000);
    values[r][col.qty] = next;
    sheet.getRange(r + 1, col.qty + 1).setValue(next);
    if (next <= 0) sheet.getRange(r + 1, col.stock + 1).setValue('немає');
    changed = true;
  });
  // noFlush = true (заказ): сброс и пометку каталога делает вызывающий после своей записи, один раз на весь заказ
  if (changed && !noFlush) { SpreadsheetApp.flush(); clearCatalogCache_(true); } // заказ покупателя: Worker не дёргаем
  return changed;
}

/** «Мої замовлення»: последние заказы этого клиента. Кто спрашивает — определяется только по подписи Telegram. */
function handleMyOrders_(body) {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };
  var user = body.initData ? verifyInitData_(String(body.initData), token) : null;
  if (!user) return { ok: false, error: 'bad_auth' };
  var uid = String(user.id);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, orders: [] };
  var col = orderCols_(sheet);
  if (col.uid < 0) return { ok: true, orders: [] };
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  var orders = [];
  var done = 0; // выполненные заказы за всё время — для программы «постійний клієнт»
  // num (необязательно): «Повторити замовлення» по ссылке startapp=re-<номер> — отдаём этот заказ в поле one, даже если он старше последних 20.
  // Заказ чужого клиента не отдаётся никогда: строки отбираются по uid из подписи.
  var wantNum = typeof body.num === 'string' && /^P-\d{1,9}$/.test(body.num) ? body.num : '';
  var one = null;
  for (var r = values.length - 1; r >= 0; r--) {
    var row = values[r];
    if (String(row[col.uid]).trim() !== uid || !cell_(row, col.num)) continue;
    if (cell_(row, col.source).indexOf('test') >= 0) continue;
    if (cell_(row, col.status) === 'виконано') done++;
    if (orders.length >= 20 && !(wantNum && !one && cell_(row, col.num) === wantNum)) continue;
    var date = col.date >= 0 ? row[col.date] : '';
    var isDate = Object.prototype.toString.call(date) === '[object Date]' && !isNaN(date.getTime());
    var again = null;
    try {
      var svc = JSON.parse(cell_(row, col.svc) || '{}');
      if (Array.isArray(svc.i) && svc.i.length) again = svc.i;
    } catch (err) { again = null; }
    var delivery = cell_(row, col.delivery);
    var entry = {
      num: cell_(row, col.num),
      date: isDate ? Utilities.formatDate(date, 'Europe/Kiev', 'dd.MM.yyyy HH:mm') : '',
      status: cell_(row, col.status) || STATUS_NEW,
      items: cell_(row, col.items),
      total: toNum_(col.total >= 0 ? row[col.total] : 0),
      delivery: delivery.toLowerCase().indexOf('пошта') >= 0 ? 'np' : 'pickup',
      i: again, ttn: svcTtnClient_(svcLive_(cell_(row, col.svc), cell_(row, col.ttn), col.ttn >= 0)), dl: delivery, city: cell_(row, col.city), branch: cell_(row, col.branch),
      paid: paidCode_(cell_(row, col.paid))
    };
    if (wantNum && !one && entry.num === wantNum) one = entry;
    if (orders.length < 20) orders.push(entry);
  }
  var res = { ok: true, orders: orders, done: done };
  if (one) res.one = one;
  return res;
}

/**
 * Проверка подписи Telegram Mini App. Возвращает объект user или null.
 * secret = HMAC_SHA256(key="WebAppData", msg=BOT_TOKEN); hash = HMAC_SHA256(key=secret, msg=data_check_string)
 */
function verifyInitData_(initData, token) {
  try {
    var params = {};
    initData.split('&').forEach(function (pair) {
      var i = pair.indexOf('=');
      if (i < 0) return;
      params[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
    });
    var hash = String(params.hash || '').toLowerCase();
    delete params.hash;
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    var check = Object.keys(params).sort().map(function (k) { return k + '=' + params[k]; }).join('\n');
    var secret = Utilities.computeHmacSha256Signature(
      Utilities.newBlob(token).getBytes(), Utilities.newBlob('WebAppData').getBytes());
    var sig = Utilities.computeHmacSha256Signature(Utilities.newBlob(check).getBytes(), secret);
    var hex = sig.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
    var diff = 0;
    for (var j = 0; j < 64; j++) diff |= hex.charCodeAt(j) ^ hash.charCodeAt(j);
    if (diff !== 0) return null;
    var age = Date.now() / 1000 - Number(params.auth_date);
    if (!(age < INIT_DATA_MAX_AGE_SEC) || age < -300) return null;
    var user = JSON.parse(params.user || 'null');
    return user && user.id ? user : null;
  } catch (err) {
    return null;
  }
}

/* ------------------------------ Лист «Замовлення» ------------------------------ */

function ensureOrdersSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_ORDERS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_ORDERS);
    sheet.getRange(1, 1, 1, ORDER_HEADERS.length).setValues([ORDER_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('B:B').setNumberFormat('dd.MM.yyyy HH:mm');
    sheet.getRange('G:G').setNumberFormat('@');
    sheet.hideColumns(ORDER_HEADERS.length);
  }
  return sheet;
}

/** headers — первая строка листа, если лист уже прочитан целиком: тогда второго обращения к таблице нет. */
function orderCols_(sheet, headers) {
  if (!headers) headers = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0];
  var col = mapHeaders_(headers, ORDER_COLS);
  if (col.num < 0 || col.status < 0) throw new Error('В листе «Замовлення» нет колонок «№» и «Статус»');
  return col;
}

/**
 * Номер следующего заказа: на единицу больше самого большого номера в листе.
 * ORDER_NUM_FLOOR (свойство скрипта, не секрет) — номер, ниже которого уже не опускаемся: после удаления тестовых заказов
 * новый заказ не получит номер старого, и старые кнопки в чате админов не попадут на чужой заказ.
 */
var PROP_ORDER_FLOOR = 'ORDER_NUM_FLOOR';
/** ORDER_LAST_NUM — последний выданный номер: обновляется при каждом заказе (orderFloorBump_) и перед очисткой тестовых данных. Берётся максимум с листом и ORDER_NUM_FLOOR. */
var PROP_ORDER_LAST = 'ORDER_LAST_NUM';
function nextOrderNumber_(sheet, col) {
  var last = sheet.getLastRow();
  var max = 0;
  try {
    var pp = scriptProps_();
    max = Math.max(0, parseInt(pp.getProperty(PROP_ORDER_FLOOR), 10) || 0, parseInt(pp.getProperty(PROP_ORDER_LAST), 10) || 0);
  } catch (err) { max = 0; }
  if (last > 1) {
    sheet.getRange(2, col.num + 1, last - 1, 1).getValues().forEach(function (r) {
      var m = String(r[0]).match(/^P-(\d+)$/);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
  }
  var n = String(max + 1);
  while (n.length < 4) n = '0' + n;
  return 'P-' + n;
}

/** Запоминает выданный номер в ORDER_LAST_NUM (только вверх). Вызывается под блокировкой заказа; сбой записи заказ не ломает. */
function orderFloorBump_(num) {
  try {
    var m = /^P-(\d+)$/.exec(String(num));
    if (!m) return;
    var n = parseInt(m[1], 10);
    var props = scriptProps_();
    var cur = parseInt(propRead_(props, PROP_ORDER_LAST, true), 10) || 0;
    if (n > cur) props.setProperty(PROP_ORDER_LAST, String(n));
  } catch (err) {
    console.warn('order floor: ' + safeErr_(err));
  }
}

/** Находит заказ по номеру. Возвращает { sheet, col, rowIndex, o } или null. */
function findOrder_(num) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!sheet) return null;
  var all = sheet.getDataRange().getValues(); // одно чтение: заголовки и заказы вместе
  if (all.length < 2) return null;
  var col = orderCols_(sheet, all[0]);
  var values = all.slice(1);
  for (var r = values.length - 1; r >= 0; r--) {
    if (String(values[r][col.num]).trim() !== num) continue;
    var row = values[r];
    var get = function (key) { return cell_(row, col[key]); };
    var svcLiveText = svcLive_(get('svc'), get('ttn'), col.ttn >= 0); // стёрли «ТТН» вручную — накладная магазина считается стёртой
    var delivery = get('delivery');
    var pay = get('pay');
    var payCode = 'cash';
    Object.keys(PAY_UA).forEach(function (k) { if (PAY_UA[k] === pay) payCode = k; });
    return {
      sheet: sheet, col: col, rowIndex: r + 2,
      o: {
        num: num, status: get('status') || STATUS_NEW, uid: get('uid'), username: get('username'),
        name: get('name'), phone: get('phone'), delivery: delivery.toLowerCase().indexOf('пошта') >= 0 ? 'np' : 'pickup',
        city: get('city'), branch: get('branch'), pay: payCode, comment: get('comment'),
        items: get('items'), total: toNum_(col.total >= 0 ? row[col.total] : 0),
        lang: get('lang') === 'ru' ? 'ru' : 'ua', source: get('source'), svc: svcLiveText, paid: get('paid'),
        npType: parseDelivery_(delivery).npType, point: parseDelivery_(delivery).point,
        ifOut: ifOutCode_(get('ifOut')) || svcIfOut_(get('svc'))
      }
    };
  }
  return null;
}

/* ------------------------------ Тексты сообщений ------------------------------ */

function adminText_(o, statusNote) {
  var isTest = String(o.source).indexOf('test') >= 0;
  var who = escHtml_(o.name);
  if (o.uid) who = '<a href="tg://user?id=' + o.uid + '">' + who + '</a>';
  if (o.username) who += ' (' + escHtml_(o.username) + ')';
  var lines = [
    (o.status === STATUS_NEW ? '🆕 ' : '') + '<b>Замовлення ' + o.num + '</b>' + (isTest ? ' · 🧪 ТЕСТ' : '') + (orderIsWh_(o) ? ' · 🏷 <b>ОПТ</b>' : ''),
    'Статус: <b>' + escHtml_(o.status) + '</b>' + (statusNote ? ' (' + escHtml_(statusNote) + ')' : ''),
    '',
    '👤 ' + who,
    '📞 ' + escHtml_(o.phone),
    '🚚 ' + escHtml_(deliveryLine_(o)),
    '💳 ' + (o.pay === 'card' && fopConfig_().on ? FOP_PAY_UA : PAY_UA[o.pay]) + (paidCode_(o.paid) !== 'unpaid' ? ' · <b>' + PAID_UA[paidCode_(o.paid)] + '</b>' : ''),
    ''
  ];
  if (o.pay === 'card' && fopConfig_().bad) lines.splice(7, 0, '⚠️ Реквізити ФОП не надіслано: перевірте FOP_IBAN');
  if (o.first || svcFirst_(o.svc)) lines.splice(2, 0, '⭐ <b>Перше замовлення</b>');
  String(o.items).split('; ').forEach(function (s) {
    if (!s) return;
    var parts = s.split('\n'); // набор: первая строка — позиция, дальше состав с отступом
    lines.push('• ' + escHtml_(parts[0]));
    parts.slice(1).forEach(function (sub) { if (sub.trim()) lines.push('    ' + escHtml_(sub.trim())); });
  });
  lines.push('');
  lines.push('<b>Разом: ' + o.total + ' ₴</b>');
  var gifts = o.gifts;
  if (!gifts) { try { gifts = JSON.parse(o.svc || '{}').g || []; } catch (err) { gifts = []; } }
  gifts.forEach(function (g) { lines.push('🎁 Подарунок до замовлення: ' + escHtml_(g)); });
  var ifOut = o.ifOut || svcIfOut_(o.svc);
  if (isIfOut_(ifOut)) lines.push('❓ Якщо немає: ' + IFOUT_UA[ifOut]);
  var ttn = o.ttn || svcTtn_(o.svc);
  if (ttn) lines.push('📮 ТТН: ' + escHtml_(ttn) + (svcTrial_(o.svc) ? ' (пробна)' : '')); // только админам
  if (o.comment) lines.push('💬 ' + escHtml_(o.comment));
  if (o.giftNote) lines.push('🎁 Підпис до подарунка: ' + escHtml_(o.giftNote)); // только в первом сообщении; позже подпись читается из «Коментар»
  return lines.join('\n').slice(0, 4000);
}

function svcFop_(svc) {
  try { return !!JSON.parse(svc || '{}').r; } catch (err) { return false; }
}

function svcFirst_(svc) {
  try { return !!JSON.parse(svc || '{}').f; } catch (err) { return false; }
}

function adminKeyboard_(num) {
  return {
    inline_keyboard: [
      [{ text: '✅ Підтвердити', callback_data: 'st:' + num + ':c' }, { text: '❌ Немає в наявності', callback_data: 'st:' + num + ':n' }],
      [{ text: '📦 Відправлено', callback_data: 'st:' + num + ':s' }, { text: '✔️ Виконано', callback_data: 'st:' + num + ':d' }],
      [{ text: '💳 Оплачено', callback_data: 'pay:' + num }]
    ]
  };
}

/* ------------------------------ Оплата на счёт ФОП ------------------------------ */

var FOP_PAY_UA = 'переказ на рахунок ФОП (IBAN)';

/**
 * Режим ФОП: Script Properties FOP_NAME, FOP_IBAN, FOP_CODE. on — все три заданы и IBAN верного формата;
 * bad — все три заданы, но IBAN не подходит (реквизиты не отправляем, админу предупреждение); иначе всё выключено.
 * Значения наружу (в ответы, логи, таблицу) не уходят: их читает только fopRequisitesText_.
 */
function fopConfig_() {
  var props = scriptProps_();
  var name = String(props.getProperty('FOP_NAME') || '').trim();
  var iban = String(props.getProperty('FOP_IBAN') || '').replace(/\s+/g, '');
  var code = String(props.getProperty('FOP_CODE') || '').trim();
  if (!name || !iban || !code) return { on: false, bad: false };
  if (!/^UA\d{27}$/.test(iban)) return { on: false, bad: true };
  return { on: true, bad: false, name: name, iban: iban, code: code };
}

/** Отдельное сообщение клиенту с реквизитами. Сумма — только o.total, посчитанная сервером. */
function fopRequisitesText_(o, f) {
  var ru = o.lang === 'ru';
  var purpose = 'Оплата за замовлення ' + o.num; // назначение одно для всех клиентов — одинаково в выписке
  return ru
    ? '💳 Реквизиты для оплаты заказа ' + escHtml_(o.num) + '\n\nПолучатель: <code>' + escHtml_(f.name) + '</code>\nIBAN: <code>' + escHtml_(f.iban) +
      '</code>\nКод (РНОКПП): <code>' + escHtml_(f.code) + '</code>\nСумма: <b>' + escHtml_(o.total) + ' ₴</b>\nНазначение платежа: <code>' + escHtml_(purpose) + '</code>\n\nНажмите на реквизиты, чтобы скопировать.'
    : '💳 Реквізити для оплати замовлення ' + escHtml_(o.num) + '\n\nОтримувач: <code>' + escHtml_(f.name) + '</code>\nIBAN: <code>' + escHtml_(f.iban) +
      '</code>\nКод (РНОКПП): <code>' + escHtml_(f.code) + '</code>\nСума: <b>' + escHtml_(o.total) + ' ₴</b>\nПризначення платежу: <code>' + escHtml_(purpose) + '</code>\n\nНатисніть на реквізити, щоб скопіювати.';
}

/** Сообщение клиенту на его языке. kind: new | c | n | s | d */
function clientText_(kind, o) {
  var ru = o.lang === 'ru';
  var n = o.num;
  if (kind === 'new') {
    var st = readSettings_();
    var giftLine = o.giftsClient && o.giftsClient.length
      ? '\n🎁 ' + (ru ? 'Подарок к заказу: ' : 'Подарунок до замовлення: ') + o.giftsClient.join('; ')
      : '';
    return ru
      ? '🧾 Заказ ' + n + ' принят. Сумма: ' + o.total + ' ₴.\n' + st.confirm_ru + giftLine + '\nВопросы по заказу — @gladiroon'
      : '🧾 Замовлення ' + n + ' прийнято. Сума: ' + o.total + ' ₴.\n' + st.confirm_ua + giftLine + '\nПитання щодо замовлення — @gladiroon';
  }
  if (kind === 'c') {
    var t = ru ? '✅ Заказ ' + n + ' подтверждён.' : '✅ Замовлення ' + n + ' підтверджено.';
    if (o.pay === 'card' && !svcFop_(o.svc)) t += ru ? '\nРеквизиты для оплаты пришлём отдельным сообщением.' : '\nРеквізити для оплати надішлемо окремим повідомленням.';
    if (o.delivery === 'np') t += ru ? '\nСообщим, когда отправим Новой почтой.' : '\nПовідомимо, коли відправимо Новою поштою.';
    else t += pickupText_(o, ru, readShop_()); // адрес и часы нужны только здесь — в остальных сообщениях настройки не читаются
    return t;
  }
  if (kind === 'n') {
    return ru
      ? '😔 К сожалению, заказ ' + n + ' сейчас выполнить не можем: товара нет в наличии. Напишите нам сюда, подберём замену.'
      : '😔 На жаль, замовлення ' + n + ' зараз виконати не можемо: товару немає в наявності. Напишіть нам сюди, підберемо заміну.';
  }
  if (kind === 's') return ru ? '📦 Заказ ' + n + ' отправлен.' : '📦 Замовлення ' + n + ' відправлено.';
  return ru ? '✔️ Заказ ' + n + ' выполнен. Спасибо, что выбрали PAMIR!' : '✔️ Замовлення ' + n + ' виконано. Дякуємо, що обрали PAMIR!';
}

/* ------------------------------ Бот: опрос Telegram ------------------------------ */

/**
 * Запускается триггером раз в минуту (см. startPolling). Забирает новые сообщения и нажатия кнопок.
 * Если включён вебхук (Script Property USE_WEBHOOK = 'true'), функция сразу выходит: update приходят в doPost (?src=tg).
 */
function pollUpdates() {
  var props = scriptProps_();
  if (props.getProperty('USE_WEBHOOK') === 'true') return; // обновления приходят через вебхук (doPost), опрос не нужен
  var token = props.getProperty('BOT_TOKEN');
  if (!token) return;
  var offset = parseInt(props.getProperty('TG_OFFSET'), 10) || 0;
  // У GET-запроса UrlFetchApp игнорирует payload, поэтому параметры — прямо в URL.
  var url = 'https://api.telegram.org/bot' + token + '/getUpdates?timeout=0&limit=50' +
    '&allowed_updates=' + encodeURIComponent('["message","callback_query"]') + (offset ? '&offset=' + offset : '');
  var data;
  try {
    data = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  } catch (err) {
    console.error('getUpdates: ' + safeErr_(err));
    return;
  }
  if (!data.ok) {
    console.error('getUpdates: ' + data.description + (data.error_code === 409 ? ' — запустите startPolling(), чтобы удалить webhook' : ''));
    return;
  }
  if (!data.result.length) return;
  var admins = adminIds_(props);
  data.result.forEach(function (u) {
    offset = u.update_id + 1;
    handleUpdate_(u, token, props, admins);
  });
  props.setProperty('TG_OFFSET', String(offset));
}

/** Общая обработка одного update (и для pollUpdates, и для вебхука): дедупликация + сообщения и кнопки. */
function handleUpdate_(u, token, props, admins) {
  if (!u || u.update_id === undefined || u.update_id === null) return;
  if (isDuplicateUpdate_(u.update_id)) return; // защита от повторной обработки
  try {
    if (u.callback_query) handleCallback_(u.callback_query, token, admins);
    else if (u.message) handleMessage_(u.message, token, props);
    else if (u.my_chat_member) handleChatMember_(u.my_chat_member);
  } catch (err) {
    console.error('update ' + u.update_id + ': ' + safeErr_(err, true));
  }
}

/** true, если update_id уже обрабатывался (CacheService, 6 ч). Блокировка — чтобы два параллельных запроса не прошли оба. */
function isDuplicateUpdate_(updateId) {
  var cache = CacheService.getScriptCache();
  var key = 'upd_' + updateId;
  var lock = LockService.getScriptLock();
  var locked = false;
  try { lock.waitLock(5000); locked = true; } catch (err) { /* без блокировки — лучше, чем потерять update */ }
  try {
    if (cache.get(key)) return true;
    cache.put(key, '1', 21600);
    return false;
  } finally {
    if (locked) lock.releaseLock();
  }
}

/** Приём update от Telegram через Cloudflare Worker. Всегда отвечает быстро и без исключений. */
function handleTelegramWebhook_(e) {
  var props = scriptProps_();
  var secret = props.getProperty('WEBHOOK_SECRET');
  var given = (e.parameter && e.parameter.key) || '';
  if (!secret || given !== secret) return ContentService.createTextOutput('forbidden');
  logBuffer_ = [];
  try {
    var update = JSON.parse((e.postData && e.postData.contents) || '{}');
    var token = props.getProperty('BOT_TOKEN');
    if (!token) {
      console.error('webhook: BOT_TOKEN не задан');
    } else {
      handleUpdate_(update, token, props, adminIds_(props));
    }
  } catch (err) {
    console.error('webhook: ' + safeErr_(err, true));
  }
  flushLog_();
  purgePending_ = false; // бот Worker не уведомляет
  return ContentService.createTextOutput('ok');
}

function handleMessage_(msg, token, props) {
  if (!msg.chat) return;
  // Админ прислал боту видеокружок или фото — отвечаем его file_id (нужен для настроек приветствия).
  if (msg.chat.type === 'private' && (msg.video_note || (msg.photo && msg.photo.length)) && adminAccess_(msg.chat.id, props)) {
    var fileId = msg.video_note ? msg.video_note.file_id : msg.photo[msg.photo.length - 1].file_id;
    tg_(token, 'sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML',
      text: (msg.video_note ? 'file_id відеокружка' : 'file_id фото') + ':\n<code>' + escHtml_(fileId) + '</code>\n\n' +
        'Натисніть на код, щоб скопіювати, і вставте в адмін-панелі → Налаштування → ' +
        (msg.video_note ? '«Відеокружок перед привітанням».' : '«Фото у привітанні бота».') });
    return;
  }
  if (handleMessage8_(msg, token, props)) return; // номер ТТН от админа, текст и фото отзыва от клиента
  if (typeof msg.text !== 'string') return; // контакт, служебные сообщения — молчим
  var text = msg.text.trim();
  if (/^\/id(@\w+)?$/i.test(text)) {
    tg_(token, 'sendMessage', { chat_id: msg.chat.id, text: 'Ваш chat id: ' + msg.chat.id });
    return;
  }
  if (msg.chat.type !== 'private') return;
  if (/^\/start(@\w+)?(\s|$)/i.test(text)) { // лист «Клієнти»: запоминаем всех, кто нажал /start
    touchClient_({ id: msg.chat.id, first_name: msg.from && msg.from.first_name, last_name: msg.from && msg.from.last_name, language_code: msg.from && msg.from.language_code });
  }
  var webappUrl = props.getProperty('WEBAPP_URL');
  if (/^\/admin(@\w+)?$/i.test(text) && adminAccess_(msg.chat.id, props) && /^https:\/\//.test(webappUrl || '')) {
    tg_(token, 'sendMessage', {
      chat_id: msg.chat.id, text: 'Адмін-панель PAMIR: замовлення та товари.',
      reply_markup: { inline_keyboard: [[{ text: '🛠 Відкрити адмін-панель', web_app: { url: appUrl_(webappUrl, 'admin=1') } }]] }
    });
    return;
  }
  var ru = String((msg.from && msg.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
  // Параметр /start: adm_… — приглашение админа, ref_… — рефералка (волна 2), иначе ID товара.
  var deep = text.match(/^\/start(?:@\w+)?\s+([A-Za-zА-Яа-яІЇЄҐіїєґ0-9_-]{1,40})$/);
  if (deep && /^adm_[0-9a-f]{8,32}$/i.test(deep[1])) {
    handleAdminInvite_(msg, deep[1].slice(4).toLowerCase(), token, props);
    return;
  }
  // Ссылка на товар: t.me/<бот>?start=DRY-039 → кнопка, которая открывает магазин сразу на этом товаре.
  if (deep && !/^ref_/i.test(deep[1]) && /^https:\/\//.test(webappUrl || '')) {
    var item = null;
    try {
      JSON.parse(getCatalogJson_()).products.forEach(function (p) { if (p.id.toLowerCase() === deep[1].toLowerCase()) item = p; });
    } catch (err) { console.error('deep link: ' + err); }
    if (item) {
      tg_(token, 'sendMessage', {
        chat_id: msg.chat.id, text: (ru && item.ru) || item.ua,
        reply_markup: { inline_keyboard: [[{ text: ru ? '🛒 Открыть товар' : '🛒 Відкрити товар',
          web_app: { url: appUrl_(webappUrl, 'p=' + encodeURIComponent(item.id)) } }]] }
      });
      return;
    }
  }
  sendWelcome_(msg, token, props, ru);
}

/** Нажатие кнопки под заказом: меняем статус, обновляем сообщения админов, пишем клиенту. */
function handleCallback_(cq, token, admins) {
  function answer(text) { tg_(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: text || '' }); }
  var fromId = String(cq.from && cq.from.id);
  var chatId = cq.message && cq.message.chat ? String(cq.message.chat.id) : '';
  if (cq.data === 'nr') { // клиент отказался от напоминаний
    stopReminders_(fromId);
    var ruUser = String((cq.from && cq.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
    answer(ruUser ? 'Больше не напоминаем' : 'Більше не нагадуємо');
    if (cq.message) tg_(token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
    return;
  }
  if (cq.data === 'mu') { // клиент отказался от рассылок: действует сразу, сообщения о заказах остаются
    mailUnsubscribe_(fromId);
    var ruMu = String((cq.from && cq.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
    answer(ruMu ? 'Рассылки отключены' : 'Розсилки вимкнено');
    tg_(token, 'sendMessage', { chat_id: fromId, text: ruMu
      ? 'Больше не присылаем рассылки. Сообщения о ваших заказах будут приходить как раньше.'
      : 'Більше не надсилаємо розсилки. Повідомлення про ваші замовлення приходитимуть, як і раніше.' });
    return;
  }
  var props = scriptProps_();
  if (handleCallback8_(cq, token, props, answer)) return; // отзывы, брошенная корзина, ТТН
  var menu = String(cq.data || '').match(/^m:(pts|apr|biz)$/);
  if (menu) { // кнопки под приветствием — для всех
    answer('');
    handleMenuCallback_(cq, menu[1], token, props);
    return;
  }
  var inv = String(cq.data || '').match(/^ai:([0-9a-f]{8,32}):([yn])$/);
  if (inv) { answer(resolveAdminInvite_(cq, inv[1], inv[2] === 'y', token, props)); return; }
  // Права проверяются при каждом нажатии: по тому, кто нажал (или по чату, если это чат из ADMIN_CHAT_IDS).
  var me = adminAccess_(fromId, props) || adminAccess_(chatId, props);
  if (!me) { answer('Немає доступу'); return; }
  var wa = String(cq.data || '').match(/^wa:(W-\d+):([tar])$/);
  if (wa) { // заявка на опт: «Взяти в роботу / Схвалити / Відхилити»
    if (!me.perms.wh) { answer('У вас немає права «Опт»'); return; }
    actor_ = { id: fromId, name: clean_((cq.from && cq.from.first_name) || me.name || '', 60) };
    var waRes = decideWhApp_(wa[1], wa[2], token, cq.message ? [chatId, cq.message.message_id] : null);
    answer(waRes.error === 'not_found' ? 'Заявку ' + wa[1] + ' не знайдено' : waRes.same ? 'Уже: ' + waRes.status : waRes.ok ? 'Заявка ' + wa[1] + ': ' + waRes.status : 'Не вдалося');
    return;
  }
  var pay = String(cq.data || '').match(/^pay:(P-\d+)$/);
  if (pay) { // «💳 Оплачено» под сообщением о заказе
    if (!me.perms.st) { answer('У вас немає права змінювати статуси замовлень'); return; }
    actor_ = { id: fromId, name: clean_((cq.from && cq.from.first_name) || me.name || '', 60) };
    var paidRes = setOrderPaid_(pay[1], 'paid', token, cq.message ? [chatId, cq.message.message_id] : null);
    if (paidRes.error === 'not_found') answer('Замовлення не знайдено / Заказ не найден');
    else if (paidRes.same) answer('Уже позначено: оплачено');
    else answer('Оплату позначено' + (paidRes.told === false ? '. Клієнту написати не вдалося' : ''));
    return;
  }
  var m = String(cq.data || '').match(/^st:(P-\d+):([cnsd])$/);
  if (!m) { answer(''); return; }
  if (!me.perms.st) { answer('У вас немає права змінювати статуси замовлень'); return; }
  actor_ = { id: fromId, name: clean_((cq.from && cq.from.first_name) || me.name || '', 60) };
  var res = setOrderStatus_(m[1], m[2], (cq.from && cq.from.first_name) || '', token, cq.message ? [chatId, cq.message.message_id] : null);
  if (res.error === 'not_found') answer('Замовлення не знайдено / Заказ не найден');
  else if (res.same) answer('Статус уже: ' + res.status);
  else answer('Статус: ' + res.status + (res.told === false ? '. Клієнту написати не вдалося' : ''));
  // Отправили Новой почтой — сразу спрашиваем номер накладной.
  if (m[2] === 's' && res.ok && !res.same && res.np && !res.ttn && chatId) askTtn_(token, chatId, fromId, m[1]);
}

/**
 * Что получит клиент при смене статуса на code (o.status — уже новый). Одна функция для отправки и для превью.
 * extra: 'fop' — реквизиты ФОП клиент получает отдельным сообщением (их текст сюда не попадает).
 */
function statusClientMessage_(o, code) {
  if (!o.uid || String(o.source).indexOf('test') >= 0) return { willSend: false, text: '', extra: '' };
  var extra = code === 'c' && o.pay === 'card' && !svcFop_(o.svc) ? 'fop' : '';
  return { willSend: true, text: clientText_(code, o), extra: extra };
}

/** Превью для админ-панели: ничего не пишет и никому не отправляет. */
function statusPreview_(num, code) {
  var status = STATUS_BY_CODE[code];
  if (!status) return { ok: false, error: 'bad_status' };
  var found = findOrder_(num);
  if (!found) return { ok: false, error: 'not_found' };
  var o = found.o;
  if (o.status === status) return { ok: true, willSend: false, text: '' }; // статус тот же — setOrderStatus_ ничего не отправит
  o.status = status;
  var cm = statusClientMessage_(o, code);
  var res = { ok: true, willSend: cm.willSend, text: cm.text };
  if (cm.extra) res.extra = cm.extra;
  return res;
}

/* ------------------------------ Админ: «Сьогодні», готовые ответы, сообщение клиенту ------------------------------ */

var ADMIN_MSG_PER_HOUR = 20;
var ADMIN_MSG_PER_ORDER_HOUR = 5; // и не больше 5 сообщений в час по одному заказу
var ADMIN_MSG_MAX = 500;

/** Числа первого экрана. Каждое число — только при своём праве; считается по всему листу, не по последним 100. */
function todayCounts_(me) {
  var out = {};
  if (me.perms.st) {
    var n = 0, s = 0;
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
    var all = sheet ? sheet.getDataRange().getValues() : [];
    if (all.length > 1) {
      var col = orderCols_(sheet, all[0]);
      for (var r = 1; r < all.length; r++) {
        var row = all[r];
        if (!cell_(row, col.num) || cell_(row, col.source).indexOf('test') >= 0) continue;
        var status = cell_(row, col.status) || STATUS_NEW;
        if (status === STATUS_NEW) n++;
        else if (status === STATUS_BY_CODE.c) s++;
      }
    }
    out.newOrders = n;
    out.toShip = s;
  }
  if (me.perms.stock || me.perms.price || me.perms.photo) {
    var list = listProductsAdmin_();
    if (me.perms.stock) out.outOfStock = list.filter(function (p) { return !p.hidden && !p.stock; }).length;
    if (me.perms.price) out.noPrice = list.filter(function (p) { return !(p.price > 0); }).length;
    if (me.perms.photo) out.noPhoto = list.filter(function (p) { return !p.hidden && !p.img; }).length;
  }
  return out;
}

/** Готовые ответы клиенту из настроек reply_N_ua / reply_N_ru: только непустые, недостающий язык берётся из другого. */
function replyTemplates_() {
  var st = readSettings_(), out = [];
  for (var i = 1; i <= 5; i++) {
    var ua = String(st['reply_' + i + '_ua'] || '').trim(), ru = String(st['reply_' + i + '_ru'] || '').trim();
    if (!ua && !ru) continue;
    out.push({ ua: ua || ru, ru: ru || ua });
  }
  return out;
}

/** Запасная блокировка для счётчиков сообщений, если Stage9b.gs не добавлен: ScriptLock с tryLock(2000). Не взяли — null. */
function adminMsgLockFallback_() {
  try { var l = LockService.getScriptLock(); return l && l.tryLock(2000) ? l : null; } catch (err) { return null; }
}

/** Сообщение клиенту от бота простым текстом (без parse_mode: разметка из текста не работает). */
function adminMessage_(me, num, rawText, token) {
  var text = multiline_(rawText, 2000).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text || text.length > ADMIN_MSG_MAX) return { ok: false, error: 'bad_form' };
  var found = findOrder_(String(num || ''));
  if (!found) return { ok: false, error: 'not_found' };
  var o = found.o;
  if (String(o.source).indexOf('test') >= 0) return { ok: false, error: 'test_order' };
  if (!/^\d+$/.test(String(o.uid || ''))) return { ok: false, error: 'no_chat' };
  // Счётчики читаются и растут под короткой блокировкой: параллельные запросы не обходят лимит. Не взяли — rate_limit.
  var cache = CacheService.getScriptCache();
  var key = 'amsg_' + (actor_ ? actor_.id : 'x'), keyOrd = 'amso_' + o.num;
  var mlock = typeof counterLock_ === 'function' ? counterLock_(2000, 2000) : adminMsgLockFallback_(); // нет Stage9b.gs — обычная блокировка скрипта
  if (!mlock) return { ok: false, error: 'rate_limit' };
  try {
    var count = parseInt(cache.get(key), 10) || 0, countOrd = parseInt(cache.get(keyOrd), 10) || 0;
    if (count >= ADMIN_MSG_PER_HOUR || countOrd >= ADMIN_MSG_PER_ORDER_HOUR) return { ok: false, error: 'rate_limit' };
    cache.put(key, String(count + 1), 3600);
    cache.put(keyOrd, String(countOrd + 1), 3600);
  } finally {
    try { mlock.releaseLock(); } catch (errU) { /* уже снята */ }
  }
  var head = (o.lang === 'ru' ? 'PAMIR · заказ ' : 'PAMIR · замовлення ') + o.num;
  var res = tg_(token, 'sendMessage', { chat_id: o.uid, text: head + '\n' + text });
  var told = !!(res && res.ok);
  logAction_(told ? 'Повідомлення клієнту' : 'Повідомлення клієнту (не доставлено)', o.num, '', text.slice(0, 100));
  return { ok: true, told: told };
}

/**
 * Меняет статус заказа: таблица → сообщения админов → сообщение клиенту.
 * Одна функция и для кнопок в Telegram, и для админ-панели.
 * told: true — клиенту написали, false — не получилось, null — писать некому (тестовый заказ).
 */
function setOrderStatus_(num, code, actor, token, extraTarget) {
  var status = STATUS_BY_CODE[code];
  if (!status) return { ok: false, error: 'bad_status' };
  var found;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    found = findOrder_(num);
    if (!found) return { ok: false, error: 'not_found' };
    if (found.o.status === status) return { ok: true, same: true, status: status, told: null };
    found.sheet.getRange(found.rowIndex, found.col.status + 1).setValue(status);
    // Остаток списывается один раз — при первом подтверждении/отправке/выполнении. Старые заказы (без svc.sv >= 2) списаны при создании.
    var stockTaken = false;
    if (code !== 'n' && found.col.svc >= 0 && String(found.o.source).indexOf('test') < 0) {
      try {
        var sk = JSON.parse(found.o.svc || '{}') || {};
        if (sk.sv >= 2 && !sk.tk && Array.isArray(sk.i)) {
          sk.tk = 1; // отметка ставится ДО списания: если списание оборвётся, повторная смена статуса не спишет остаток второй раз
          found.o.svc = JSON.stringify(sk);
          found.sheet.getRange(found.rowIndex, found.col.svc + 1).setValue(found.o.svc);
          stockTaken = takeFromStock_(sk.i, true);
        }
      } catch (err) { console.error('stock: ' + safeErr_(err, true)); }
    }
    if (code === 'd' && found.col.svc >= 0) { // когда заказ выполнен — от этого времени считаем просьбу об отзыве
      try {
        var sv = JSON.parse(found.o.svc || '{}') || {};
        if (!sv.dn) { sv.dn = Date.now(); found.o.svc = JSON.stringify(sv); found.sheet.getRange(found.rowIndex, found.col.svc + 1).setValue(found.o.svc); }
      } catch (err) { /* служебная ячейка испорчена — отзыв просто не попросим */ }
    }
    SpreadsheetApp.flush();
    if (stockTaken) clearCatalogCache_(); // «Залишок» изменился: каталог пересоберётся (из админ-панели — и Worker узнает)
    logAction_('Замовлення: статус', num, found.o.status, status);
  } finally {
    lock.releaseLock();
  }
  perfMark_('таблиця');

  var o = found.o;
  o.status = status;
  var note = (actor ? actor + ', ' : '') + Utilities.formatDate(new Date(), 'Europe/Kiev', 'dd.MM HH:mm');
  var targets = [];
  try { targets = (JSON.parse(o.svc || '{}').m) || []; } catch (err) { targets = []; }
  if (extraTarget && !targets.some(function (t) { return String(t[0]) === String(extraTarget[0]) && t[1] === extraTarget[1]; })) {
    targets.push(extraTarget);
  }
  // Сообщения о заказе у всех админов обновляются одной пачкой (параллельно), а не по очереди.
  var adminNote = adminText_(o, note), adminKb = adminKeyboard_(o.num);
  tgAll_(token, targets.map(function (t) {
    return ['editMessageText', { chat_id: t[0], message_id: t[1], text: adminNote, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: adminKb }];
  }));
  var told = null;
  var cm = statusClientMessage_(o, code);
  if (cm.willSend) {
    var msg = { chat_id: o.uid, text: cm.text };
    var webapp = scriptProps_().getProperty('WEBAPP_URL');
    if (code === 'd' && /^https:\/\//.test(webapp || '')) {
      msg.reply_markup = { inline_keyboard: [[{ text: o.lang === 'ru' ? '🔁 Повторить заказ' : '🔁 Повторити замовлення',
        web_app: { url: webapp + (webapp.indexOf('?') < 0 ? '?' : '&') + 'view=orders' } }]] };
    }
    told = !!tg_(token, 'sendMessage', msg).ok; // клиенту — отдельным вызовом: результат нужен точно
  }
  perfMark_('Telegram');
  return { ok: true, status: status, told: told, np: o.delivery === 'np', ttn: svcTtn_(o.svc) };
}

/* ------------------------------ Служебное ------------------------------ */

/**
 * Текст ошибки без секретов: значения BOT_TOKEN и WEBHOOK_SECRET, подстрока bot<цифры>:<символы> и «голый» токен вырезаются.
 * Применять ко всему, что из исключения UrlFetchApp уходит в console, Logger или ответ.
 */
function safeErr_(err, withStack) {
  var s;
  try {
    s = typeof err === 'string' ? err : (withStack && err && err.stack) ? String(err.stack) : String(err);
  } catch (e0) { s = 'error'; }
  try {
    var props = scriptProps_();
    ['BOT_TOKEN', 'WEBHOOK_SECRET', 'NP_API_KEY'].forEach(function (k) {
      var v = props.getProperty(k);
      if (v && String(v).length >= 4) {
        v = String(v);
        s = s.split(v).join('***');
        var enc = encodeURIComponent(v);
        if (enc !== v) s = s.split(enc).join('***');
      }
    });
  } catch (e1) { /* свойства недоступны — остаётся шаблон ниже */ }
  return s.replace(/bot\d+:[^\s\/'"?&]+/gi, 'bot***').replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '***')
    .replace(/(secret_token"?\s*[:=]\s*"?)[^"\s&,}]+/gi, '$1***'); // если текст ошибки повторяет тело setWebhook
}

function tg_(token, method, payload) {
  try {
    var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(payload || {}), muteHttpExceptions: true
    });
    return tgResult_(res, method, payload);
  } catch (err) {
    return { ok: false, description: safeErr_(err) };
  }
}

function tgResult_(res, method, payload) {
  var out = JSON.parse(res.getContentText());
  // 403 на отправку сообщения — клиент заблокировал бота: помечаем в листе «Клієнти».
  if (out && out.ok === false && out.error_code === 403 && payload && payload.chat_id && /^send/.test(method)) markClientBlocked_(payload.chat_id, true);
  return out;
}

/**
 * Несколько вызовов Telegram одной пачкой: идут параллельно, время — как у одного.
 * calls: [[method, payload], …]. Используется там, где повтор безвреден (правка уже отправленного сообщения).
 */
function tgAll_(token, calls) {
  if (!calls.length) return [];
  if (calls.length === 1) return [tg_(token, calls[0][0], calls[0][1])];
  try {
    var responses = UrlFetchApp.fetchAll(calls.map(function (c) {
      return { url: 'https://api.telegram.org/bot' + token + '/' + c[0], method: 'post', contentType: 'application/json',
        payload: JSON.stringify(c[1] || {}), muteHttpExceptions: true };
    }));
    return responses.map(function (res, i) {
      try { return tgResult_(res, calls[i][0], calls[i][1]); } catch (err) { return { ok: false, description: safeErr_(err) }; }
    });
  } catch (err) {
    console.warn('tgAll: ' + safeErr_(err));
    return calls.map(function (c) { return tg_(token, c[0], c[1]); }); // пачка не ушла целиком — по одному, как раньше
  }
}

function adminIds_(props) {
  return String(props.getProperty('ADMIN_CHAT_IDS') || '').split(/[,;\s]+/).filter(function (s) { return /^-?\d+$/.test(s); });
}

function clean_(v, max) {
  return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

/** Текст от клиента не должен стать формулой в таблице. */
function safeCell_(s) {
  s = String(s || '');
  return /^[=+\-@]/.test(s) ? '\'' + s : s;
}

/**
 * Метка источника (?startapp=qr1): только [a-z0-9_-], 1…24 знака, строчные. Не метки: ID товара, ref_…, adm_…, rec…
 * ids — множество ID товаров в верхнем регистре (если известно). Невалидное → '' (молча отбрасывается).
 */
function srcLabel_(raw, ids, listed) {
  var s = String(raw === null || raw === undefined ? '' : raw);
  if (!/^[a-z0-9_-]{1,24}$/.test(s)) return '';
  if (/^(ref_|adm_|rec|re-)/.test(s)) return ''; // re-<номер> — «Повторити замовлення» из сообщения бота, не источник
  if (/^[a-z]{3}-\d{3}$/.test(s)) return ''; // форма ID товара (DRY-039, SET-001)
  if (ids && ids[s.toUpperCase()]) return '';
  if (listed && srcList_().indexOf(s) < 0) return ''; // при записи — только метки из настройки src_list
  return s;
}

/** Разрешённые метки источников из настройки src_list (по умолчанию qr1,qr2,insert). На витрину не уходит. */
function srcList_() {
  var raw = '';
  try { raw = String(readSettings_().src_list || ''); } catch (err) { raw = ''; }
  if (!raw.trim()) raw = SRC_LIST_DEFAULT;
  return raw.toLowerCase().split(/[\s,;]+/).filter(function (x) { return /^[a-z0-9_-]{1,24}$/.test(x); });
}

/** ID товаров из каталога (из кэша) в верхнем регистре; не вышло — null. */
function catalogIdSet_() {
  try {
    var set = {};
    JSON.parse(getCatalogJson_()).products.forEach(function (p) { set[String(p.id).toUpperCase()] = true; });
    return set;
  } catch (err) {
    return null;
  }
}

function escHtml_(s) {
  return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function weightLabel_(g) {
  return g >= 1000 ? String(g / 1000).replace('.', ',') + ' кг' : g + ' г';
}

/* ---------------- Функции, которые запускаются руками из редактора ---------------- */

/** Запустить один раз: включает опрос Telegram раз в минуту и создаёт лист «Замовлення». */
function startPolling() {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) throw new Error('Сначала добавьте BOT_TOKEN в Свойства скрипта (Настройки проекта).');
  if (scriptProps_().getProperty('USE_WEBHOOK') === 'true') {
    throw new Error('Включён webhook (USE_WEBHOOK = true). startPolling удалил бы его, и бот замолчал бы. Если опрос действительно нужен, сначала удалите свойство USE_WEBHOOK.');
  }
  var me = tg_(token, 'getMe', {});
  if (!me.ok) throw new Error('Telegram не принял токен: ' + me.description);
  tg_(token, 'deleteWebhook', {});
  stopPolling();
  ScriptApp.newTrigger('pollUpdates').timeBased().everyMinutes(1).create();
  ensureOrdersSheet_();
  console.log('Готово. Бот @' + me.result.username + ' опрашивается раз в минуту. Напишите боту /id, ответ придёт в течение минуты.');
}

/** Выключает опрос (например, на время отпуска). */
function stopPolling() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'pollUpdates') ScriptApp.deleteTrigger(t);
  });
}

/** Проверка настроек: токен, список админов, пробное сообщение каждому админу. */
function testBot() {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  if (!token) throw new Error('Нет BOT_TOKEN в Свойствах скрипта.');
  var me = tg_(token, 'getMe', {});
  console.log(me.ok ? 'Токен в порядке: @' + me.result.username : 'Токен не принят: ' + me.description);
  var admins = adminIds_(props);
  console.log('Админы (ADMIN_CHAT_IDS): ' + (admins.length ? admins.join(', ') : 'не заданы'));
  console.log('Владелец (OWNER_CHAT_ID): ' + (props.getProperty('OWNER_CHAT_ID') || 'не задан — владельцем считается первый id из ADMIN_CHAT_IDS: ' + (ownerId_(props) || 'нет')));
  admins.forEach(function (id) {
    var res = tg_(token, 'sendMessage', { chat_id: id, text: 'PAMIR: перевірка зв\'язку ✅' });
    console.log(id + ': ' + (res.ok ? 'сообщение доставлено' : 'НЕ доставлено (' + res.description + '). Этот человек должен нажать Start у бота.'));
  });
  console.log('WEBAPP_URL: ' + (props.getProperty('WEBAPP_URL') || 'не задан'));
  console.log('Тестовые заказы из браузера: ' + (props.getProperty('ALLOW_TEST_ORDERS') === '1' ? 'разрешены (перед запуском удалите ALLOW_TEST_ORDERS)' : 'выключены'));
  var polling = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'pollUpdates'; });
  console.log('Опрос Telegram: ' + (polling ? 'включён' : 'выключен, запустите startPolling'));
}

/* ======================================================================== */
/* ЭТАП 4: подключение магазина к боту                                        */
/* ======================================================================== */

/**
 * Запустить один раз из редактора. Ставит кнопку меню «Магазин», команды и описание бота,
 * удаляет webhook и включает опрос. Повторный запуск безопасен: всё просто выставится заново.
 */
function setup() {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  var webapp = props.getProperty('WEBAPP_URL');
  if (!token) throw new Error('Нет BOT_TOKEN в Свойствах скрипта.');
  if (!/^https:\/\//.test(webapp || '')) throw new Error('Нет WEBAPP_URL в Свойствах скрипта (должен начинаться с https://).');

  // Если события идут через webhook (Cloudflare Worker), опрос включать нельзя: он удалит webhook и бот замолчит.
  if (props.getProperty('USE_WEBHOOK') === 'true') {
    ensureOrdersSheet_();
    console.log('Webhook включён (USE_WEBHOOK = true): опрос не трогаем.');
  } else {
    startPolling();
  }

  var steps = [
    ['Кнопка меню «Магазин»', 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Магазин', web_app: { url: webapp } } }],
    // Покупателям в меню команд — только /start. Команда /id по-прежнему отвечает, если её набрать (нужна, чтобы добавить админа), но в меню её видят только админы.
    ['Команды (UA)', 'setMyCommands', { commands: CUSTOMER_COMMANDS_UA }],
    ['Команды (RU)', 'setMyCommands', { language_code: 'ru', commands: CUSTOMER_COMMANDS_RU }],
    ['Описание (UA)', 'setMyDescription', { description:
      'PAMIR — горіхи, сухофрукти та східні солодощі з Центрального ринку Харкова. Курага з власного саду в Ісфарі.\n\nНатисніть «Магазин», зберіть кошик і оформіть замовлення: самовивіз з ринку або Нова пошта.' }],
    ['Описание (RU)', 'setMyDescription', { language_code: 'ru', description:
      'PAMIR — орехи, сухофрукты и восточные сладости с Центрального рынка Харькова. Курага из собственного сада в Исфаре.\n\nНажмите «Магазин», соберите корзину и оформите заказ: самовывоз с рынка или Новая почта.' }],
    ['Короткое описание (UA)', 'setMyShortDescription', { short_description: 'Горіхи, сухофрукти, східні солодощі. Центральний ринок, Харків' }],
    ['Короткое описание (RU)', 'setMyShortDescription', { language_code: 'ru', short_description: 'Орехи, сухофрукты, восточные сладости. Центральный рынок, Харьков' }]
  ];
  // Админам — дополнительная команда /admin (видна только в их чатах с ботом).
  adminList_(props).filter(function (x) { return x.active; }).map(function (x) { return x.id; }).forEach(function (id) {
    steps.push(['Команды админа ' + id, 'setMyCommands', { scope: { type: 'chat', chat_id: id }, commands: [
      { command: 'start', description: 'Відкрити магазин' },
      { command: 'admin', description: 'Адмін-панель: замовлення і товари' },
      { command: 'id', description: 'Показати мій chat id' }] }]);
  });
  var failed = 0;
  steps.forEach(function (s) {
    var res = tg_(token, s[1], s[2]);
    if (!res.ok) failed++;
    console.log(s[0] + ': ' + (res.ok ? 'готово' : 'ОШИБКА — ' + res.description + (s[1] === 'setMyCommands' && s[2].scope ? ' (этот админ ещё не нажал Start у бота)' : '')));
  });
  console.log(failed
    ? 'Не всё получилось: ' + failed + ' шаг(ов) с ошибкой, см. выше.'
    : 'Всё готово. Закройте и заново откройте чат с ботом: слева от поля ввода появится кнопка «Магазин».');
}


/* ======================================================================== */
/* ЭТАП 5: админ-панель (заказы и товары)                                     */
/* ======================================================================== */
/*
 * Все действия admin.* выполняются только если подпись Telegram верна И id пользователя есть
 * в ADMIN_CHAT_IDS. Проверка идёт при каждом запросе; тестового обхода (?debug=1) здесь нет.
 */

function handleAdmin_(body) {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };
  var user = verifyInitData_(String(body.initData || ''), token);
  var me = user ? adminAccess_(user.id, props) : null;
  perfMark_('підпис і права');
  if (!me) return { ok: false, error: 'forbidden' };
  if (perf_) perf_.admin = true; // замеры отдаются только действующему админу
  actor_ = { id: String(user.id), name: clean_((user.first_name || '') + (user.username ? ' @' + user.username : ''), 60) || me.name || ROLE_UA[me.role] };
  var mine = { role: me.role, perms: Object.keys(me.perms) };
  /** Нет права — отказ. Витрина прячет такие кнопки, но решает всегда сервер. */
  function deny(perm) { return me.perms[perm] ? null : { ok: false, error: 'no_perm', need: perm }; }
  var a = body.action;
  var no;

  if (a === 'admin.me') return { ok: true, me: mine, permList: PERMS };
  if (a === 'admin.orders') { // просмотр заказов есть у каждого админа
    var orders = listOrders_();
    if (!me.perms.stats) orders.stats = null;
    orders.me = mine;
    orders.replies = replyTemplates_();
    if (!me.perms.st && orders.orders) orders.orders.forEach(function (x) { delete x.ttnDel; }); // «Видалити ТТН» — только с правом «Замовлення: статуси»
    if (me.perms.st && typeof npTtnOn_ === 'function' && npTtnOn_()) orders.npTtn = 1; // Stage9b2.gs: «Створити ТТН» доступно (ключ и все NP_SENDER_*)
    return orders;
  }
  if (a === 'admin.today') return { ok: true, today: todayCounts_(me) }; // любой активный админ; числа — по его правам
  if (a === 'admin.statusPreview') return deny('st') || statusPreview_(String(body.num || ''), String(body.code || ''));
  if (a === 'admin.message') return deny('st') || adminMessage_(me, body.num, body.text, token);
  if (a === 'admin.status') {
    return deny('st') || setOrderStatus_(String(body.num || ''), String(body.code || ''), user.first_name || '', token, null);
  }
  if (a === 'admin.products') return { ok: true, products: listProductsAdmin_(), categories: listCategoriesAdmin_(), me: mine };
  if (a === 'admin.product') {
    var patch = body.patch || {};
    // Пустая правка (нет ни одного известного ключа): ничего не пишем, кэш каталога не сбрасываем, Worker не трогаем.
    if (typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).some(function (k) { return Object.prototype.hasOwnProperty.call(PATCH_PERM, k); })) return { ok: false, error: 'bad_form' };
    no = null;
    Object.keys(patch).forEach(function (k) { if (!no && PATCH_PERM[k]) no = deny(PATCH_PERM[k]); });
    return no || updateProduct_(String(body.id || ''), patch, false);
  }
  if (a === 'admin.productAdd') return deny('text') || deny('price') || deny('stock') || updateProduct_('', body.patch || {}, true);
  if (a === 'admin.photo') return deny('photo') || savePhoto_(String(body.id || ''), String(body.data || ''));
  if (a === 'admin.category') return deny('cats') || saveCategory_(body.category || {});
  // Волна 2а: архив товаров, удаление категорий и админов. Права проверяются здесь, при каждом запросе.
  if (a === 'admin.archiveList') return deny('text') || listArchive_();
  if (a === 'admin.archive') return deny('text') || archiveProduct_(String(body.id || ''));
  if (a === 'admin.restore') return deny('text') || restoreProduct_(String(body.id || ''));
  if (a === 'admin.purge') { // удалить навсегда может только полный админ или владелец
    if (me.role !== 'owner' && me.role !== 'admin') return { ok: false, error: 'no_perm', need: 'full' };
    return purgeProduct_(String(body.id || ''));
  }
  if (a === 'admin.categoryDelete') return deny('cats') || deleteCategory_(body.code, body.moveTo);
  if (a === 'admin.adminDelete') return deny('admins') || deleteAdmin_(me, body, props, token);
  if (a === 'admin.stats') {
    var denied = deny('stats');
    if (denied) return denied;
    var st9 = salesStats_(true);
    var srcList = [];
    try { srcList = sourcesStats_(SpreadsheetApp.getActiveSpreadsheet()); } catch (err) { console.warn('sources: ' + err); }
    st9.sources = srcList;
    st9.cartRemind = cartRemindStats_(); // { sent30, muted30 }: настоящие данные с момента ведения журнала в листе «Кошики»
    return st9;
  }
  if (a === 'admin.settings') return deny('settings') || { ok: true, fields: settingsFields_() };
  if (a === 'admin.settingsSave') return deny('settings') || saveSettings_(body.values || {});
  if (a === 'admin.admins') return deny('admins') || listAdmins_(props);
  if (a === 'admin.adminInvite') return deny('admins') || inviteAdmin_(me, body, props);
  if (a === 'admin.adminSave') return deny('admins') || saveAdmin_(me, body, props, token);
  if (a === 'admin.log') return deny('admins') || listLog_();
  if (a === 'admin.ttn') return deny('st') || setTtn_(String(body.num || ''), String(body.ttn || ''), token);
  if (a === 'admin.ttn.preview') return deny('st') || (typeof npTtnPreview_ === 'function' ? npTtnPreview_(String(body.num || ''), body) : { ok: false, error: 'off' }); // Stage9b2.gs
  if (a === 'admin.ttn.delete') return deny('st') || (typeof npTtnDelete_ === 'function' ? npTtnDelete_(body) : { ok: false, error: 'off' }); // Stage9b2.gs: удалить пробную накладную (до 24 ч)
  if (a === 'admin.ttn.create') return deny('st') || (typeof npTtnCreate_ === 'function' ? npTtnCreate_(body, token) : { ok: false, error: 'off' });
  // Рассылка (право «Розсилка»). Порядок «черновик → тільки мені → отправка» проверяет сервер.
  if (a === 'admin.mail') return deny('mail') || listMail_();
  if (a === 'admin.mailSave') return deny('mail') || saveMail_(body);
  if (a === 'admin.mailCount') return deny('mail') || (function () { var c = mailCount_(body.seg || {}, ''); return { ok: true, n: c.n, skip: c.skip }; })();
  if (a === 'admin.mailTest') return deny('mail') || testMail_(String(body.id || ''), me, token);
  if (a === 'admin.mailSend') return deny('mail') || startMail_(String(body.id || ''), String(body.at || ''), token);
  if (a === 'admin.mailCancel') return deny('mail') || cancelMail_(String(body.id || ''));
  if (a === 'admin.recipePhoto') return deny('mail') || recipePhoto_(String(body.id || '')); // фото рецепта для шаблона рассылки
  if (a === 'admin.wh') return deny('wh') || listWh_();
  if (a === 'admin.whDecide') return deny('wh') || decideWhApp_(String(body.id || ''), String(body.d || ''), token, null);
  if (a === 'admin.whRevoke') return deny('wh') || revokeWholesaler_(String(body.uid || ''));
  if (a === 'admin.paid') return deny('st') || setOrderPaid_(String(body.num || ''), String(body.state || ''), token, null); // «Оплачено» / «Повернено»
  if (a === 'admin.reviews') return deny('reviews') || listReviews_();
  if (a === 'admin.review') return deny('reviews') || moderateReview_(String(body.id || ''), body.ok === true, token);
  return { ok: false, error: 'unknown_action' };
}

/** Последние 100 заказов (новые сверху) и итоги за сегодня и за 7 дней. */
function listOrders_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  var stats = { today: { n: 0, sum: 0 }, week: { n: 0, sum: 0 } };
  if (!sheet) return { ok: true, orders: [], stats: stats };
  var all = sheet.getDataRange().getValues(); // одно чтение: заголовки и заказы вместе
  if (all.length < 2) return { ok: true, orders: [], stats: stats };
  var col = orderCols_(sheet, all[0]);
  var values = all.slice(1);
  var now = new Date();
  var todayKey = Utilities.formatDate(now, 'Europe/Kiev', 'yyyy-MM-dd');
  var weekAgo = now.getTime() - 7 * 24 * 3600 * 1000;
  var orders = [];
  for (var r = values.length - 1; r >= 0; r--) {
    var row = values[r];
    var num = cell_(row, col.num);
    if (!num) continue;
    var date = col.date >= 0 ? row[col.date] : '';
    var isDate = Object.prototype.toString.call(date) === '[object Date]' && !isNaN(date.getTime());
    var status = cell_(row, col.status) || STATUS_NEW;
    var source = cell_(row, col.source);
    var total = toNum_(col.total >= 0 ? row[col.total] : 0);
    // В итоги не идут тестовые, отменённые и те, где товара не оказалось.
    if (isDate && source.indexOf('test') < 0 && status !== 'немає в наявності' && status !== 'скасовано') {
      if (Utilities.formatDate(date, 'Europe/Kiev', 'yyyy-MM-dd') === todayKey) { stats.today.n++; stats.today.sum += total; }
      if (date.getTime() >= weekAgo) { stats.week.n++; stats.week.sum += total; }
    }
    if (orders.length < 100) {
      orders.push({
        num: num, date: isDate ? Utilities.formatDate(date, 'Europe/Kiev', 'dd.MM HH:mm') : String(date || ''),
        status: status, uid: cell_(row, col.uid), username: cell_(row, col.username), name: cell_(row, col.name),
        phone: cell_(row, col.phone), delivery: cell_(row, col.delivery), city: cell_(row, col.city),
        branch: cell_(row, col.branch), pay: cell_(row, col.pay), comment: cell_(row, col.comment),
        items: cell_(row, col.items), total: total, test: source.indexOf('test') >= 0, ttn: svcTtn_(svcLive_(cell_(row, col.svc), cell_(row, col.ttn), col.ttn >= 0)),
        paid: paidCode_(cell_(row, col.paid)), wh: orderIsWh_({ svc: cell_(row, col.svc) }) ? 1 : 0,
        lang: cell_(row, col.lang).toLowerCase() === 'ru' ? 'ru' : 'ua'
      });
      var svcCell = col.svc >= 0 ? svcLive_(cell_(row, col.svc), cell_(row, col.ttn), col.ttn >= 0) : '';
      if (svcTrial_(svcCell)) orders[orders.length - 1].ttnTrial = 1; // пробная накладная: пометка только для админа
      if (svcCell.indexOf('"tr"') >= 0 && typeof npDelOk_ === 'function' && npDelOk_(svcCell, now.getTime())) orders[orders.length - 1].ttnDel = 1; // Stage9b2.gs: накладную можно удалить (создана магазином, моложе 24 ч)
    }
  }
  return { ok: true, orders: orders, stats: stats };
}

/** headers — первая строка листа, если лист уже прочитан целиком: тогда второго обращения к таблице нет. */
function productCols_(sheet, headers) {
  var hdr = headers || sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var col = mapHeaders_(hdr, PRODUCT_COLS);
  ['id', 'nameUa', 'type', 'stock'].forEach(function (k) {
    if (col[k] < 0) throw new Error('В листе «Товари» не найдена колонка: ' + PRODUCT_COLS[k][0]);
  });
  return fixProductCols_(col, hdr);
}

function adminProduct_(row, col) {
  var info = priceInfo_(cell_(row, col.type), cell_(row, col.packs), col.pKg >= 0 ? row[col.pKg] : '', col.pUnit >= 0 ? row[col.pUnit] : '');
  return {
    id: cell_(row, col.id), cat: cell_(row, col.catUa), ua: cell_(row, col.nameUa), ru: cell_(row, col.nameRu), t: info.t,
    packs: cell_(row, col.packs), price: info.t === 'w' ? toNum_(col.pKg >= 0 ? row[col.pKg] : 0) : toNum_(col.pUnit >= 0 ? row[col.pUnit] : 0),
    stock: isInStock_(cell_(row, col.stock)) ? 1 : 0, hidden: isYes_(cell_(row, col.hidden)) ? 1 : 0,
    img: normalizePhoto_(cell_(row, col.photo)), dUa: cell_(row, col.descUa), dRu: cell_(row, col.descRu),
    wh: toNum_(col.whPrice >= 0 ? row[col.whPrice] : 0), wm: cell_(row, col.whMin),
    whn: (function () { var n = col.whMinKg >= 0 ? toNum_(row[col.whMinKg]) : 0; return n > 0 ? String(n).replace('.', ',') : ''; })(),
    badge: badgeCode_(cell_(row, col.badge)), old: toNum_(col.oldPrice >= 0 ? row[col.oldPrice] : 0),
    qty: (function () { var q = col.qty >= 0 ? leftQty_(row[col.qty]) : null; return q === null ? '' : String(q).replace('.', ','); })(),
    end: (function () { var e = col.saleEnd >= 0 ? saleEnd_(row[col.saleEnd], 'Europe/Kiev') : null; return e ? e.day : ''; })(),
    cUa: cell_(row, col.compUa), cRu: cell_(row, col.compRu),
    eUa: cell_(row, col.howUa), eRu: cell_(row, col.howRu), tags: tagList_(cell_(row, col.tags)).join(', ')
  };
}

/** Товары для админ-панели: только те же клиентские колонки, служебные (закупка, маржа) не читаются. */
function listProductsAdmin_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCTS);
  var values = sheet.getDataRange().getValues();
  var col = productCols_(sheet, values[0]);
  var list = [];
  var gone = deletedIdSet_();
  for (var r = 1; r < values.length; r++) {
    var p = adminProduct_(values[r], col);
    if (!p.id || !p.ua) continue;
    if (gone[p.id]) p.reused = 1; // такой ID уже был у товара, удалённого навсегда
    list.push(p);
  }
  return list;
}

var TYPE_UA = { w: 'вагова', p: 'упаковка', u: 'шт' };

function multiline_(v, max) {
  return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * Правка товара или (create = true) добавление нового.
 * patch: { cat, t, ua, ru, packs, price, stock, hidden, img, dUa, dRu, wh, wm } — любое подмножество.
 * Новый товар получает ID автоматически: код категории + следующий номер (DRY-088).
 */
function updateProduct_(id, patch, create) {
  if (!create && !id) return { ok: false, error: 'bad_form' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_PRODUCTS);
    var values = sheet.getDataRange().getValues();
    var col = productCols_(sheet, values[0]);
    var cat = null;
    if (patch.cat !== undefined) { // лист «Категорії» читается, только когда категория действительно меняется
      listCategoriesAdmin_().forEach(function (c) { if (c.ua === patch.cat || c.code === patch.cat) cat = c; });
      if (!cat) return { ok: false, error: 'bad_form' };
    }
    if (patch.t !== undefined && !TYPE_UA[patch.t]) return { ok: false, error: 'bad_form' };
    if (patch.price !== undefined && !(Number(patch.price) >= 0 && Number(patch.price) < 1000000)) return { ok: false, error: 'bad_form' };
    if (patch.wh !== undefined && !(Number(patch.wh) >= 0 && Number(patch.wh) < 1000000)) return { ok: false, error: 'bad_form' };
    if (patch.old !== undefined && !(Number(patch.old) >= 0 && Number(patch.old) < 1000000)) return { ok: false, error: 'bad_form' };
    if (patch.badge !== undefined && patch.badge !== '' && !BADGE_UA[patch.badge]) return { ok: false, error: 'bad_form' };
    if (patch.qty !== undefined && patch.qty !== '' && !(toNum_(patch.qty) >= 0 && toNum_(patch.qty) < 100000)) return { ok: false, error: 'bad_form' };
    if (patch.whn !== undefined && patch.whn !== '' && !(toNum_(patch.whn) >= 0 && toNum_(patch.whn) < 100000)) return { ok: false, error: 'bad_form' };
    if (patch.end !== undefined && patch.end !== '' && !saleEnd_(patch.end, 'Europe/Kiev')) return { ok: false, error: 'bad_form' };
    if (typeof patch.ua === 'string' && !clean_(patch.ua, 120)) return { ok: false, error: 'bad_form' };
    if (typeof patch.img === 'string' && patch.img && !/^https:\/\//i.test(patch.img)) return { ok: false, error: 'bad_form' };

    var r = -1;
    var beforeLog = null;
    if (create) {
      if (!cat || !patch.t || typeof patch.ua !== 'string') return { ok: false, error: 'bad_form' };
      var prefix = /^[A-Z0-9]{2,6}$/.test(cat.code) ? cat.code : 'PRD';
      var max = 0;
      for (var k = 1; k < values.length; k++) {
        var m = cell_(values[k], col.id).match(/^([A-Z0-9]+)-(\d+)$/);
        if (m && m[1] === prefix) max = Math.max(max, parseInt(m[2], 10));
      }
      max = Math.max(max, reservedIdMax_(prefix)); // номера архивных и удалённых навсегда товаров заново не выдаются
      var n = String(max + 1);
      while (n.length < 3) n = '0' + n;
      id = prefix + '-' + n;
      var blank = [];
      for (var b = 0; b < sheet.getLastColumn(); b++) blank.push('');
      blank[col.id] = id;
      blank[col.stock] = patch.stock ? 'є' : 'немає';
      sheet.appendRow(blank);
      r = sheet.getLastRow() - 1;
    } else {
      for (var i = 1; i < values.length; i++) if (cell_(values[i], col.id) === id) { r = i; break; }
      if (r < 0) return { ok: false, error: 'not_found' };
      beforeLog = adminProduct_(values[r], col);
    }

    // shadow — строка товара в памяти: в неё попадает всё, что пишется в таблицу. По ней собирается ответ,
    // и перечитывать строку из таблицы после записи не нужно.
    var shadow = (create ? blank : values[r]).slice();
    function set(c, value) {
      if (c < 0) return;
      sheet.getRange(r + 1, c + 1).setValue(value);
      while (shadow.length <= c) shadow.push('');
      shadow[c] = typeof value === 'string' && value.charAt(0) === '\'' ? value.slice(1) : value; // апостроф в начале — «это текст», в ячейке его нет
    }
    function text(key, c, max) { if (typeof patch[key] === 'string') set(c, safeCell_(clean_(patch[key], max))); }
    if (cat) { set(col.catUa, cat.ua); set(col.catRu, cat.ru); }
    if (patch.t !== undefined) set(col.type, TYPE_UA[patch.t]);
    text('ua', col.nameUa, 120); text('ru', col.nameRu, 120); text('packs', col.packs, 80); text('wm', col.whMin, 40);
    if (typeof patch.dUa === 'string') set(col.descUa, safeCell_(multiline_(patch.dUa, 600)));
    if (typeof patch.dRu === 'string') set(col.descRu, safeCell_(multiline_(patch.dRu, 600)));
    if (typeof patch.img === 'string') set(col.photo, patch.img);
    if (patch.stock !== undefined) set(col.stock, patch.stock ? 'є' : 'немає');
    if (patch.wh !== undefined) set(col.whPrice, Number(patch.wh) > 0 ? Math.round(Number(patch.wh) * 100) / 100 : '');
    // Колонки, которых в таблице ещё нет, добавляются в конец при первой записи.
    function ensureCol(key, title) {
      if (col[key] < 0) {
        col[key] = sheet.getLastColumn();
        sheet.getRange(1, col[key] + 1).setValue(title);
      }
    }
    if (patch.hidden !== undefined) {
      ensureCol('hidden', 'Приховати з вітрини');
      set(col.hidden, patch.hidden ? 'так' : '');
    }
    if (patch.badge !== undefined && (patch.badge || col.badge >= 0)) {
      ensureCol('badge', 'Бейдж');
      set(col.badge, BADGE_UA[patch.badge] || '');
    }
    if (patch.old !== undefined && (Number(patch.old) > 0 || col.oldPrice >= 0)) {
      ensureCol('oldPrice', 'Стара ціна');
      set(col.oldPrice, Number(patch.old) > 0 ? Math.round(Number(patch.old) * 100) / 100 : '');
    }
    if (patch.qty !== undefined && (patch.qty !== '' || col.qty >= 0)) {
      ensureCol('qty', 'Залишок');
      set(col.qty, patch.qty === '' ? '' : Math.round(toNum_(patch.qty) * 1000) / 1000);
    }
    if (patch.whn !== undefined && (toNum_(patch.whn) > 0 || col.whMinKg >= 0)) {
      ensureCol('whMinKg', 'Опт: мін, кг');
      set(col.whMinKg, toNum_(patch.whn) > 0 ? Math.round(toNum_(patch.whn) * 1000) / 1000 : '');
    }
    if (typeof patch.tags === 'string' && (patch.tags.trim() || col.tags >= 0)) {
      ensureCol('tags', 'Теги');
      set(col.tags, safeCell_(tagList_(patch.tags).join(', ')));
    }
    [['cUa', 'compUa', 'Склад (UA)'], ['cRu', 'compRu', 'Состав (RU)'], ['eUa', 'howUa', 'Як їсти (UA)'], ['eRu', 'howRu', 'Как есть (RU)']].forEach(function (c) { // колонка создаётся, только когда текст впервые вписали
      if (typeof patch[c[0]] !== 'string' || (!patch[c[0]].trim() && col[c[1]] < 0)) return;
      ensureCol(c[1], c[2]);
      set(col[c[1]], safeCell_(multiline_(patch[c[0]], 400)));
    });
    if (patch.end !== undefined && (patch.end !== '' || col.saleEnd >= 0)) {
      ensureCol('saleEnd', 'Акція до');
      // Текстом ДД.ММ.РРРР: так дата не зависит от часового пояса таблицы.
      set(col.saleEnd, patch.end === '' ? '' : '\'' + saleEnd_(patch.end, 'Europe/Kiev').day.split('-').reverse().join('.'));
    }
    var isWeight = patch.t !== undefined ? patch.t === 'w'
      : priceInfo_(create ? '' : cell_(values[r], col.type), '', 0, 0).t === 'w';
    if (patch.price !== undefined || (patch.t !== undefined && !create)) {
      var old = create ? 0 : (col.pKg >= 0 ? toNum_(values[r][col.pKg]) : 0) || (col.pUnit >= 0 ? toNum_(values[r][col.pUnit]) : 0);
      var price = patch.price !== undefined ? Math.round(Number(patch.price) * 100) / 100 : old;
      // Цена живёт в колонке своего типа; вторую очищаем, чтобы не осталось старого значения.
      set(col.pKg, isWeight && price ? price : '');
      set(col.pUnit, !isWeight && price ? price : '');
      if (col.p100 >= 0 && !sheet.getRange(r + 1, col.p100 + 1).getFormula()) set(col.p100, isWeight && price ? Math.round(price) / 10 : '');
    }
    SpreadsheetApp.flush();
    clearCatalogCache_();
    var result = { ok: true, product: adminProduct_(shadow, col) };
    if (actor_) logProductDiff_(beforeLog, result.product);
  } finally {
    lock.releaseLock();
  }
  perfMark_('таблиця');
  // Товар снова в наличии — пишем тем, кто просил сообщить. Сбой рассылки правку не отменяет.
  if (patch.stock === true || patch.stock === 1) {
    try { notifyBackInStock_(); } catch (err) { console.error('back in stock: ' + safeErr_(err, true)); }
  }
  return result;
}

/* ------------------------------ Фото товаров ------------------------------ */

var PHOTO_FOLDER_NAME = 'PAMIR — фото товарів';

function photoFolder_() {
  var props = scriptProps_();
  var id = props.getProperty('PHOTO_FOLDER_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (err) { /* папку удалили — создадим новую */ }
  }
  var folder = DriveApp.createFolder(PHOTO_FOLDER_NAME);
  props.setProperty('PHOTO_FOLDER_ID', folder.getId());
  return folder;
}

/** Фото приходит из админ-панели уже сжатым (JPEG, base64). Кладём в папку на Google Drive, ссылку — в таблицу. */
function savePhoto_(id, data) {
  if (!id) return { ok: false, error: 'bad_form' };
  var bytes;
  try { bytes = Utilities.base64Decode(data); } catch (err) { return { ok: false, error: 'bad_form' }; }
  if (bytes.length < 500 || bytes.length > 1100000 || (bytes[0] & 255) !== 0xFF || (bytes[1] & 255) !== 0xD8) {
    return { ok: false, error: 'bad_form' };
  }
  var file = photoFolder_().createFile(Utilities.newBlob(bytes, 'image/jpeg', id + '-' + Date.now() + '.jpg'));
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return updateProduct_(id, { img: 'https://drive.google.com/file/d/' + file.getId() + '/view' }, false);
}

/** Запустить один раз из редактора: выдаёт доступ к Google Drive и создаёт папку для фото. */
function setupPhotos() {
  var folder = photoFolder_();
  console.log('Папка для фото готова: ' + folder.getUrl());
}

/* ------------------------------ Категории ------------------------------ */

var CATEGORY_ICONS = ['nut', 'cherry', 'candy', 'flame', 'leaf', 'coffee', 'sweet', 'set'];

function listCategoriesAdmin_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CATEGORIES);
  if (!sheet) return [];
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var col = mapHeaders_(values[0], CATEGORY_COLS);
  var list = [];
  for (var r = 1; r < values.length; r++) {
    var code = cell_(values[r], col.code);
    var ua = cell_(values[r], col.ua);
    if (!code || !ua) continue;
    list.push({ code: code, ua: ua, ru: cell_(values[r], col.ru) || ua, icon: cell_(values[r], col.icon).toLowerCase(),
      order: toNum_(col.order >= 0 ? values[r][col.order] : 0) || 999 });
  }
  list.sort(function (a, b) { return a.order - b.order; });
  return list;
}

/** Добавить (isNew) или изменить категорию. При переименовании названия меняются и в строках товаров. */
function saveCategory_(c) {
  var code = String(c.code || '').trim().toUpperCase();
  var ua = clean_(c.ua, 40);
  var ru = clean_(c.ru, 40) || ua;
  var icon = CATEGORY_ICONS.indexOf(String(c.icon)) >= 0 ? String(c.icon) : '';
  var order = Math.round(Number(c.order));
  if (!ua || !(order >= 1 && order <= 999) || !/^[A-Z]{2,5}$/.test(code)) return { ok: false, error: 'bad_form' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_CATEGORIES);
    if (!sheet) return { ok: false, error: 'not_found' };
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], CATEGORY_COLS);
    if (col.code < 0 || col.ua < 0) return { ok: false, error: 'not_found' };
    var r = -1;
    for (var i = 1; i < values.length; i++) if (cell_(values[i], col.code).toUpperCase() === code) { r = i; break; }
    if (c.isNew) {
      if (r >= 0) return { ok: false, error: 'exists' };
      var blank = [];
      for (var b = 0; b < sheet.getLastColumn(); b++) blank.push('');
      blank[col.code] = code;
      sheet.appendRow(blank);
      r = sheet.getLastRow() - 1;
    } else if (r < 0) {
      return { ok: false, error: 'not_found' };
    }
    var oldUa = c.isNew ? '' : cell_(values[r], col.ua);
    function set(k, value) { if (col[k] >= 0) sheet.getRange(r + 1, col[k] + 1).setValue(value); }
    set('ua', safeCell_(ua)); set('ru', safeCell_(ru)); set('icon', icon); set('order', order);

    if (oldUa && oldUa !== ua) { // товары ссылаются на категорию по названию
      var ps = ss.getSheetByName(SHEET_PRODUCTS);
      var pc = productCols_(ps);
      var pv = ps.getDataRange().getValues();
      for (var k = 1; k < pv.length; k++) {
        if (pc.catUa >= 0 && cell_(pv[k], pc.catUa) === oldUa) {
          ps.getRange(k + 1, pc.catUa + 1).setValue(ua);
          if (pc.catRu >= 0) ps.getRange(k + 1, pc.catRu + 1).setValue(ru);
        }
      }
    } else if (!c.isNew && cell_(values[r], col.ru) !== ru) {
      var ps2 = ss.getSheetByName(SHEET_PRODUCTS);
      var pc2 = productCols_(ps2);
      var pv2 = ps2.getDataRange().getValues();
      for (var q = 1; q < pv2.length; q++) {
        if (pc2.catUa >= 0 && pc2.catRu >= 0 && cell_(pv2[q], pc2.catUa) === ua) ps2.getRange(q + 1, pc2.catRu + 1).setValue(ru);
      }
    }
    SpreadsheetApp.flush();
    clearCatalogCache_();
    logAction_(c.isNew ? 'Категорія: додано' : 'Категорія: зміна', code, oldUa, ua + ' / ' + ru + ' · №' + order + (icon ? ' · ' + icon : ''));
    return { ok: true, categories: listCategoriesAdmin_() };
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------ Настройки магазина ------------------------------ */

var SHEET_SETTINGS = 'Налаштування';
/** [ключ, подпись для админа, значение по умолчанию]. Лист «Налаштування»: Ключ · Значення · Опис. */
var SETTINGS_DEF = [
  ['notice_ua', 'Оголошення у шапці вітрини (UA). Порожньо — без оголошення', ''],
  ['notice_ru', 'Объявление в шапке витрины (RU)', ''],
  ['notice_text_ua', 'Смужка запуску вгорі вітрини (UA). Порожньо — смужки немає; головніша за оголошення', ''],
  ['notice_text_ru', 'Полоска запуска вверху витрины (RU)', ''],
  ['bot_short_ua', 'Короткий опис бота (UA, до 120 знаків). Пункт меню «Оновити опис бота»', 'Горіхи, сухофрукти та спеції з Центрального ринку Харкова. Магазин щойно відкрився — питання: @gladiroon'],
  ['bot_short_ru', 'Краткое описание бота (RU, до 120 знаков)', 'Орехи, сухофрукты и специи с Центрального рынка Харькова. Магазин только открылся — вопросы: @gladiroon'],
  ['bot_desc_ua', 'Опис бота (UA, до 512 знаків)', 'PAMIR — родинна крамниця на Центральному ринку Харкова. Курага з нашого саду в Ісфарі, горіхи, сухофрукти та спеції від батька. Онлайн-магазин щойно запрацював: якщо щось не так або є питання щодо замовлення — пишіть @gladiroon.'],
  ['bot_desc_ru', 'Описание бота (RU, до 512 знаков)', 'PAMIR — семейная лавка на Центральном рынке Харькова. Курага из нашего сада в Исфаре, орехи, сухофрукты и специи от отца. Онлайн-магазин только заработал: если что-то не так или есть вопросы по заказу — пишите @gladiroon.'],
  ['address_ua', 'Адреса самовивозу (UA)', SHOP_DEFAULTS.PICKUP_ADDRESS_UA],
  ['address_ru', 'Адрес самовывоза (RU)', SHOP_DEFAULTS.PICKUP_ADDRESS_RU],
  ['hours_ua', 'Години роботи (UA)', SHOP_DEFAULTS.PICKUP_HOURS_UA],
  ['hours_ru', 'Часы работы (RU)', SHOP_DEFAULTS.PICKUP_HOURS_RU],
  ['pay_cash', 'Оплата при отриманні', 'так'],
  ['pay_card', 'Оплата переказом на картку', 'так'],
  ['pay_cod', 'Накладений платіж (Нова пошта)', 'так'],
  ['min_order', 'Мінімальна сума замовлення, ₴ (0 — без обмеження)', '0'],
  ['feature_id', 'Блок угорі каталогу: ID товару (наприклад DRY-039). Порожньо — без блоку', ''],
  ['feature_title_ua', 'Блок угорі каталогу: заголовок (UA)', 'Наша курага'],
  ['feature_title_ru', 'Блок вверху каталога: заголовок (RU)', 'Наша курага'],
  ['feature_text_ua', 'Блок угорі каталогу: текст (UA)', 'З нашого родинного саду в Ісфарі, Таджикистан.'],
  ['feature_text_ru', 'Блок вверху каталога: текст (RU)', 'Из нашего семейного сада в Исфаре, Таджикистан.'],
  ['greeting_ua', 'Привітання бота (UA). {name} — ім’я клієнта', 'Вітаємо, {name}! Це PAMIR — наша родинна справа на Центральному ринку Харкова: горіхи, сухофрукти та східні солодощі.\nНаша гордість — курага з власного саду в Ісфарі.\nВідкрийте магазин, зберіть кошик, а ми підтвердимо замовлення тут, у чаті.'],
  ['greeting_ru', 'Приветствие бота (RU). {name} — имя клиента', 'Здравствуйте, {name}! Это PAMIR — наше семейное дело на Центральном рынке Харькова: орехи, сухофрукты и восточные сладости.\nНаша гордость — курага из собственного сада в Исфаре.\nОткройте магазин, соберите корзину, а мы подтвердим заказ здесь, в чате.'],
  ['greeting_back_ua', 'Привітання для клієнта, який уже замовляв (UA). {name} — ім’я', 'З поверненням, {name}! Раді бачити вас знову.\nЗвичне замовлення можна повторити в один дотик.'],
  ['greeting_back_ru', 'Приветствие для клиента, который уже заказывал (RU). {name} — имя', 'С возвращением, {name}! Рады видеть вас снова.\nПривычный заказ можно повторить в одно касание.'],
  ['welcome_photo', 'Фото у привітанні бота: посилання https:// або file_id (надішліть фото боту — він відповість кодом). Порожньо — картинка PAMIR', ''],
  ['welcome_video_note', 'Відеокружок перед привітанням: file_id (надішліть кружок боту — він відповість кодом). Порожньо — без кружка', ''],
  ['contact', 'Кнопка «Написати нам»: @username або номер +380… Порожньо — кнопки немає', ''],
  ['biz_soon_ua', 'Текст кнопки «Для бізнесу (опт)» у боті (UA)', 'Працюємо з кафе, магазинами та офісами. Заповніть коротку заявку — відповімо тут, у Telegram.'],
  ['biz_soon_ru', 'Текст кнопки «Для бизнеса (опт)» в боте (RU)', 'Работаем с кафе, магазинами и офисами. Заполните короткую заявку — ответим здесь, в Telegram.'],
  ['confirm_ua', 'Текст клієнту після прийняття замовлення (UA)', 'Ми підтвердимо наявність і напишемо вам сюди.'],
  ['confirm_ru', 'Текст клиенту после принятия заказа (RU)', 'Мы подтвердим наличие и напишем вам сюда.'],
  ['gift_from', 'Подарунок від суми замовлення, ₴ (0 — вимкнено)', '0'],
  ['gift_text_ua', 'Подарунок від суми: що саме даруємо (UA), наприклад «100 г кураги»', ''],
  ['gift_text_ru', 'Подарок от суммы: что именно дарим (RU)', ''],
  ['loyal_every', 'Постійний клієнт: подарунок до кожного N-го замовлення (0 — вимкнено, мінімум 2)', '0'],
  ['loyal_text_ua', 'Постійний клієнт: що даруємо (UA)', ''],
  ['loyal_text_ru', 'Постоянный клиент: что дарим (RU)', ''],
  ['remind_days', 'Нагадати про повторне замовлення через N днів після виконаного (0 — вимкнено, мінімум 7)', '0'],
  ['remind_text_ua', 'Текст нагадування (UA)', 'Вітаємо! Запаси горіхів і сухофруктів, мабуть, закінчуються. Попереднє замовлення можна повторити в один дотик.'],
  ['low_stock', '«Залишилось N шт»: показувати, коли залишок не більший за це число (для вагових — 2 кг)', '5'],
  ['fresh_days', 'Бейдж «Свіжа поставка»: скільки днів після дати з колонки «Свіжа поставка» (0 — вимкнено)', '14'],
  ['review_days', 'Попросити відгук через N днів після статусу «виконано» (0 — вимкнено)', '2'],
  ['cart_remind_hours', 'Нагадати про покинутий кошик через N годин (0 — вимкнено)', '3'],
  ['cart_mute_days', 'Кнопка «Не нагадувати» у нагадуванні про кошик: на скільки днів вимкнути нагадування (за замовчуванням 30, не більше 365)', '30'],
  ['theme', 'Сезонна тема вітрини: порожньо — звичайна, newyear — Новий рік, navruz — Весна/Навруз', ''],
  ['theme_until', 'Сезонна тема діє до цієї дати включно (ДД.ММ.РРРР, за київським часом). Порожньо — без обмеження', ''],
  ['ny_snow', 'Новий рік: падаючий сніг на вітрині (1 — так, 0 — ні)', '0'],
  ['ny_ids', 'Новий рік: добірка «Подарунки до свят» — ID товарів через кому (до 12). Порожньо — без добірки', ''],
  ['ny_order_until_ua', 'Новий рік: рядок про строк (UA), наприклад «Замовлення до 26.12 відправимо до свята». Порожньо — без рядка', ''],
  ['ny_order_until_ru', 'Новый год: строка о сроке (RU)', ''],
  ['gift_note', 'Поле «Підпис до подарунка» в оформленні (1 — так, 0 — ні)', '0'],
  ['home_rails_max', 'Скільки стрічок товарів показувати на головній (від 1 до 8)', '3'],
  ['story_title_ua', 'Сторінка «Від саду до столу»: заголовок (UA)', 'Від саду до столу'],
  ['story_title_ru', 'Страница «От сада до стола»: заголовок (RU)', 'От сада до стола'],
  ['story_text_ua', 'Сторінка «Від саду до столу»: текст (UA), кожен абзац з нового рядка. Порожньо — сторінки немає', 'Наш сад — в Ісфарі, на півночі Таджикистану. Тут наша родина вирощує абрикоси.\nКоли абрикоси достигають, ми збираємо врожай і сушимо його — так виходить курага.\nКурагу привозимо до Харкова, на Центральний ринок. Тут ми зустрічаємо покупців на наших точках.\nЗапитуйте про сад і курагу — розповімо з радістю.'],
  ['story_text_ru', 'Страница «От сада до стола»: текст (RU), каждый абзац с новой строки', 'Наш сад — в Исфаре, на севере Таджикистана. Здесь наша семья выращивает абрикосы.\nКогда абрикосы созревают, мы собираем урожай и сушим его — так получается курага.\nКурагу привозим в Харьков, на Центральный рынок. Здесь мы встречаем покупателей на наших точках.\nСпрашивайте про сад и курагу — расскажем с радостью.'],
  ['story_photos', 'Сторінка «Від саду до столу»: посилання на фото (https://…), кожне з нового рядка', ''],
  ['mail_every_days', 'Розсилка: не частіше ніж раз на N днів одній людині (0 — без обмеження)', '7'],
  ['referral_on', '«Пригости друга»: 1 — увімкнено, 0 — вимкнено', '0'],
  ['referral_gift_ua', '«Пригости друга»: який пробник даруємо (UA), наприклад «50 г кураги». Порожньо — функція вимкнена', ''],
  ['referral_gift_ru', '«Угости друга»: какой пробник дарим (RU)', ''],
  ['referral_min_order', '«Пригости друга»: мінімальна сума першого замовлення друга, ₴ (0 — без обмеження)', '0'],
  ['src_list', 'Мітки джерел (?startapp=…), які записуються в таблицю: через кому, латиницею (наприклад qr1, qr2, insert). Інші мітки відкидаються. Порожньо — qr1,qr2,insert', 'qr1,qr2,insert'],
  ['father_ids', 'Добірка «Спеції від батька» на головній: ID товарів через кому (наприклад SPC-001, SPC-004). Порожньо — без блоку', ''],
  ['father_title_ua', 'Добірка «Спеції від батька»: заголовок (UA)', 'Спеції від батька'],
  ['father_title_ru', 'Подборка «Специи от отца»: заголовок (RU)', 'Специи от отца'],
  ['father_text_ua', 'Добірка «Спеції від батька»: текст під заголовком (UA). Порожньо — без тексту', ''],
  ['father_text_ru', 'Подборка «Специи от отца»: текст под заголовком (RU)', ''],
  ['remind_text_ru', 'Текст напоминания (RU)', 'Здравствуйте! Запасы орехов и сухофруктов, наверное, заканчиваются. Прошлый заказ можно повторить в одно касание.'],
  ['hint_tag', 'Підказка в кошику: тег товару, при якому вона з’являється, наприклад «для плову» (колонка «Теги»). Порожньо — підказки немає', 'для плову'],
  ['hint_id', 'Підказка в кошику: ID товару, який пропонуємо додати, наприклад SET-001. Порожньо — підказки немає', 'SET-001'],
  ['hint_text_ua', 'Підказка в кошику (UA): {ціна} замінюється ціною товару з таблиці, наприклад «До плову: набір спецій від батька — {ціна}». Порожньо — підказки немає', 'До плову: набір спецій від батька — {ціна}'],
  ['hint_text_ru', 'Подсказка в корзине (RU): {цена} заменяется ценой товара из таблицы, например «К плову: набор специй от отца — {цена}». Пусто — подсказки нет', 'К плову: набор специй от отца — {цена}'],
  ['followup1_days', 'Після замовлення: через скільки днів після статусу «Виконано» запитати «Як вам замовлення?» (0 — вимкнено), рекомендуємо 3; поки увімкнено, окреме прохання оцінити замовлення (review_days) не надсилається', '0'],
  ['followup2_days', 'Після замовлення: через скільки днів після статусу «Виконано» надіслати рецепт і кнопку «Повторити замовлення» (0 — вимкнено), рекомендуємо 21; поки увімкнено, старе нагадування remind_days не надсилається', '0'],
  ['followup2_text_ua', 'Після замовлення, друге повідомлення (UA): короткий текст, якщо до куплених товарів немає рецепта. Порожньо і рецепта немає — повідомлення не надсилається', 'Вітаємо! Запаси горіхів і сухофруктів, мабуть, закінчуються. Попереднє замовлення можна повторити в один дотик.'],
  ['followup2_text_ru', 'После заказа, второе сообщение (RU): короткий текст, если к купленным товарам нет рецепта', 'Здравствуйте! Запасы орехов и сухофруктов, наверное, заканчиваются. Прошлый заказ можно повторить в одно касание.'],
  ['digest_hour', 'Ранкове зведення адмінам зі статистикою: о котрій годині (0–23, за київським часом), наприклад 9. Порожньо — зведення вимкнено', ''],
  ['max_new_orders', 'Скільки непідтверджених замовлень («новий») за 7 днів може мати один покупець (0 — без обмеження, до 50), рекомендуємо 3', '3'],
  ['orders_hour_alert', 'Скільки замовлень за годину вважати незвично багато: власнику прийде одне повідомлення (0 — вимкнено, до 1000), рекомендуємо 20. Замовлення при цьому приймаються', '20'],
  ['orders_hour_max', 'Скільки замовлень за годину приймати максимум; далі магазин відповідає «зайнято» (0 — без обмеження, до 1000). Залишайте 0, якщо немає атаки', '0'],
  ['np_track_hours', 'Нова пошта: раз на скільки годин перевіряти, чи посилка прибула у відділення, і написати клієнту (0 — вимкнено), рекомендуємо 3; клієнт отримає одне повідомлення, коли посилка прибуде. Працює лише з ключем Нової пошти', '0']
].concat([1, 2, 3, 4, 5].reduce(function (acc, i) { // готовые ответы клиенту в админ-панели (необязательные, до 300 знаков)
  acc.push(['reply_' + i + '_ua', 'Готова відповідь клієнту № ' + i + ' (UA, до 300 знаків). Порожньо — шаблону немає', '']);
  acc.push(['reply_' + i + '_ru', 'Готовый ответ клиенту № ' + i + ' (RU, до 300 знаков)', '']);
  return acc;
}, [])).concat([
  // Служебная настройка выпуска Б4: ставится сама пунктом меню «Очистити тестові дані перед відкриттям». В панели не показывается и не меняется.
  ['client_data_version', 'Версія даних на телефонах покупців. Змінюється сама після очищення тестових даних. Вручну не міняти', '']
]);
var SRC_LIST_DEFAULT = 'qr1,qr2,insert';
var SETTINGS_NUM = { max_new_orders: 50, orders_hour_alert: 1000, orders_hour_max: 1000, np_track_hours: 24, followup1_days: 60, followup2_days: 365, referral_min_order: 100000, mail_every_days: 365, min_order: 100000, gift_from: 100000, loyal_every: 100, remind_days: 365, low_stock: 1000, fresh_days: 365, review_days: 60, cart_remind_hours: 72, cart_mute_days: 365 };
var SETTINGS_MAY_BE_EMPTY = ['notice_ua', 'notice_ru', 'notice_text_ua', 'notice_text_ru', 'feature_id', 'gift_text_ua', 'gift_text_ru', 'loyal_text_ua', 'loyal_text_ru',
  'welcome_photo', 'welcome_video_note', 'contact', 'theme', 'story_text_ua', 'story_text_ru', 'story_photos',
  'father_ids', 'father_text_ua', 'father_text_ru', 'referral_gift_ua', 'referral_gift_ru',
  'hint_tag', 'hint_id', 'hint_text_ua', 'hint_text_ru', 'followup2_text_ua', 'followup2_text_ru', 'digest_hour',
  'theme_until', 'ny_ids', 'ny_order_until_ua', 'ny_order_until_ru', 'client_data_version',
  'reply_1_ua', 'reply_1_ru', 'reply_2_ua', 'reply_2_ru', 'reply_3_ua', 'reply_3_ru', 'reply_4_ua', 'reply_4_ru', 'reply_5_ua', 'reply_5_ru'];
var settingsMemo_ = null;
var settingsExtra_ = {}; // строки листа «Налаштування», которых нет в SETTINGS_DEF и нужны отдельно (cod_note_ua / cod_note_ru): ключ есть — значение, ключа нет — свойства нет

function isYes_(v) {
  return /^(так|да|yes|true|1|є|x|х|\+)$/i.test(String(v === null || v === undefined ? '' : v).trim());
}

/** Значения настроек: лист «Налаштування», а пока его нет — значения по умолчанию (и старые PICKUP_* из свойств). */
function readSettings_() {
  if (settingsMemo_) return settingsMemo_;
  var out = {};
  var props = scriptProps_();
  SETTINGS_DEF.forEach(function (d) { out[d[0]] = d[2]; });
  var extra = {};
  [['address_ua', 'PICKUP_ADDRESS_UA'], ['address_ru', 'PICKUP_ADDRESS_RU'], ['hours_ua', 'PICKUP_HOURS_UA'], ['hours_ru', 'PICKUP_HOURS_RU']]
    .forEach(function (m) { var v = props.getProperty(m[1]); if (v) out[m[0]] = v; });
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SETTINGS);
  if (sheet && sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (row) {
      var key = String(row[0] || '').trim();
      if (key in out) {
        var rv = row[1];
        if (key === 'theme_until') { // таблица могла превратить дату в дату: возвращаем текстом ГГГГ-ММ-ДД
          if (Object.prototype.toString.call(rv) === '[object Date]' && !isNaN(rv.getTime())) rv = Utilities.formatDate(rv, 'Europe/Kiev', 'yyyy-MM-dd');
          rv = String(rv === null || rv === undefined ? '' : rv).replace(/^'/, '');
        }
        if (key === 'client_data_version' && Object.prototype.toString.call(rv) === '[object Date]' && !isNaN(rv.getTime())) { // таблица могла превратить «2026-11-21T10:15» в дату
          var cdvTz = 'Europe/Kiev';
          try { cdvTz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || cdvTz; } catch (e) { /* пояс по умолчанию */ }
          rv = Utilities.formatDate(rv, cdvTz, 'yyyy-MM-dd') + 'T' + Utilities.formatDate(rv, cdvTz, 'HH:mm');
        }
        out[key] = String(rv === null || rv === undefined ? '' : rv).trim();
      } else if (COD_NOTE_KEYS.indexOf(key) >= 0) {
        extra[key] = multiline_(row[1], 300); // «ключ есть, значение пустое» отличимо от «ключа нет»
      }
    });
  }
  // Пустой обязательный текст заменяем значением по умолчанию: бот не должен слать пустое сообщение.
  SETTINGS_DEF.forEach(function (d) { if (!out[d[0]] && SETTINGS_MAY_BE_EMPTY.indexOf(d[0]) < 0) out[d[0]] = d[2]; });
  settingsMemo_ = out;
  settingsExtra_ = extra;
  return out;
}

function settingsFields_() {
  var st = readSettings_();
  return SETTINGS_DEF.filter(function (d) { return d[0] !== 'client_data_version'; }).map(function (d) { return { k: d[0], label: d[1], v: st[d[0]] }; }); // служебную версию данных панель не видит
}

function saveSettings_(values) {
  var next = {};
  var current = readSettings_();
  SETTINGS_DEF.forEach(function (d) {
    var k = d[0];
    if (values[k] === undefined || k === 'client_data_version') { next[k] = current[k]; return; } // версию данных на телефонах меняет только очистка тестовых данных
    if (k.indexOf('pay_') === 0) next[k] = values[k] === true || isYes_(values[k]) ? 'так' : 'ні';
    else if (k === 'home_rails_max') next[k] = String(railsMax_(values[k]));
    else if (k === 'ny_snow' || k === 'gift_note') next[k] = values[k] === true || /^(1|так|да|yes|true)$/i.test(String(values[k]).trim()) ? '1' : '0';
    else if (k === 'ny_ids') next[k] = idList_(values[k], 12).join(', ');
    else if (k === 'theme_until') next[k] = themeUntilParse_(values[k]) ? themeUntilParse_(values[k]).split('-').reverse().join('.') : '';
    else if (k === 'digest_hour') { var dh = String(values[k] === null || values[k] === undefined ? '' : values[k]).trim(); next[k] = /^\d{1,2}$/.test(dh) && Number(dh) <= 23 ? String(Number(dh)) : ''; }
    else if (SETTINGS_NUM[k]) next[k] = String(Math.max(0, Math.min(SETTINGS_NUM[k], Math.round(toNum_(values[k])))));
    else if (k === 'feature_id') next[k] = featureIds_(clean_(values[k], 120)).join(', ');
    else if (k === 'src_list') next[k] = String(values[k] === null ? '' : values[k]).toLowerCase().split(/[\s,;]+/).filter(function (x) { return /^[a-z0-9_-]{1,24}$/.test(x); }).slice(0, 30).join(',');
    else if (k === 'hint_id') next[k] = idList_(values[k], 1).join('');
    else if (k === 'father_ids') next[k] = idList_(values[k], 20).join(', ');
    else if (k === 'referral_on') next[k] = /^(1|так|да|yes|true)$/i.test(String(values[k]).trim()) || values[k] === true ? '1' : '0';
    else if (k === 'theme') next[k] = /^(newyear|navruz)$/.test(String(values[k]).trim().toLowerCase()) ? String(values[k]).trim().toLowerCase() : '';
    else if (k.indexOf('reply_') === 0) next[k] = multiline_(values[k], 300);
    else next[k] = multiline_(values[k], k.indexOf('story_') === 0 ? 3000 : (k.indexOf('bot_desc_') === 0 ? 512 : 500));
  });
  if (!isYes_(next.pay_cash) && !isYes_(next.pay_card)) return { ok: false, error: 'no_payment' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_SETTINGS);
      sheet.getRange(1, 1, 1, 3).setValues([['Ключ', 'Значення', 'Опис']]).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
    var rows = SETTINGS_DEF.map(function (d) { return [d[0], d[0] === 'theme_until' && next[d[0]] ? '\'' + next[d[0]] : safeCell_(next[d[0]]), d[1]]; });
    var keepRows = []; // строки cod_note_*: панель их не знает, но и затирать их не должна
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, 3).getValues().forEach(function (r) { if (COD_NOTE_KEYS.indexOf(String(r[0] === null || r[0] === undefined ? '' : r[0]).trim()) >= 0) keepRows.push(r); });
    rows = rows.concat(keepRows);
    sheet.getRange(2, 1, rows.length, 3).setValues(rows);
    SpreadsheetApp.flush();
    SETTINGS_DEF.forEach(function (d) {
      if (String(current[d[0]]) !== String(next[d[0]])) logAction_('Налаштування', d[0], current[d[0]], next[d[0]]);
    });
  } finally {
    lock.releaseLock();
  }
  settingsMemo_ = null;
  clearCatalogCache_();
  return { ok: true, fields: settingsFields_() };
}


/* ============================ ЭТАП 6: статистика продаж ============================ */

var SHEET_STATS = 'Статистика';

/** Пункт меню PAMIR → «Оновити статистику продажів». */
function menuStats() {
  var res = salesStats_(true);
  SpreadsheetApp.getUi().alert('Статистику оновлено. Замовлень враховано: ' + res.all.n + '. Дивіться аркуш «' + SHEET_STATS + '».');
}

/**
 * Продажи по дням и по товарам. В расчёт не идут тестовые заказы, отменённые и «немає в наявності».
 * write = true — заодно переписывает лист «Статистика» (его не правят руками: он каждый раз создаётся заново).
 */
function salesStats_(write) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_ORDERS);
  var tz = 'Europe/Kiev';
  var now = new Date();
  var from30 = now.getTime() - 30 * 24 * 3600 * 1000;
  var days = {}, dayKeys = [];
  var prodAll = {}, prod30 = {};
  var all = { n: 0, sum: 0 }, m30 = { n: 0, sum: 0 };
  var buyers = {}; // uid → число заказов: для доли повторных покупок

  function addProduct(map, key, name, q, kg, sum) {
    var x = map[key] || (map[key] = { name: name, q: 0, kg: 0, sum: 0, n: 0 });
    x.q += q; x.kg += kg; x.sum += sum; x.n++;
  }

  if (sheet && sheet.getLastRow() > 1) {
    var col = orderCols_(sheet);
    var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
    values.forEach(function (row) {
      if (!cell_(row, col.num)) return;
      var status = cell_(row, col.status) || STATUS_NEW;
      if (cell_(row, col.source).indexOf('test') >= 0 || status === 'немає в наявності' || status === 'скасовано') return;
      var date = col.date >= 0 ? row[col.date] : '';
      if (Object.prototype.toString.call(date) !== '[object Date]' || isNaN(date.getTime())) return;
      var total = toNum_(col.total >= 0 ? row[col.total] : 0);
      var key = Utilities.formatDate(date, tz, 'yyyy-MM-dd');
      if (!days[key]) { days[key] = { d: key, n: 0, sum: 0 }; dayKeys.push(key); }
      days[key].n++; days[key].sum += total;
      all.n++; all.sum += total;
      var buyer = col.uid >= 0 ? cell_(row, col.uid) : '';
      if (buyer) buyers[buyer] = (buyers[buyer] || 0) + 1;
      var recent = date.getTime() >= from30;
      if (recent) { m30.n++; m30.sum += total; }

      var compact = null;
      try { compact = JSON.parse(cell_(row, col.svc) || '{}').i || null; } catch (err) { compact = null; }
      var parts = cell_(row, col.items).split('; ');
      parts.forEach(function (text, idx) {
        var m = text.split('\n')[0].match(/^(.*) × (\d+) = (\d+) ₴$/);
        if (!m) return;
        var name = m[1], q = Number(m[2]), sum = Number(m[3]);
        var pkey = name, kg = 0;
        var c = compact && compact.length === parts.length ? compact[idx] : null;
        if (c) {
          var g = Number(c[1]) || 0;
          pkey = String(c[0]);
          if (g > 0) {
            kg = g * q / 1000;
            var tail = ' ' + weightLabel_(g);
            if (name.slice(-tail.length) === tail) name = name.slice(0, -tail.length);
          }
        }
        addProduct(prodAll, pkey, name, q, kg, sum);
        if (recent) addProduct(prod30, pkey, name, q, kg, sum);
      });
    });
  }

  function top(map) {
    return Object.keys(map).map(function (k) { var x = map[k]; x.kg = Math.round(x.kg * 1000) / 1000; return x; })
      .sort(function (a, b) { return b.sum - a.sum; });
  }
  dayKeys.sort().reverse();
  var dayList = dayKeys.map(function (k) { return days[k]; });
  var p30 = top(prod30), pAll = top(prodAll);

  // Средний чек, повторные покупки и воронка (лист «Події»).
  var buyerIds = Object.keys(buyers);
  var repeatBuyers = buyerIds.filter(function (k) { return buyers[k] >= 2; }).length;
  var kpi = {
    aov30: m30.n ? Math.round(m30.sum / m30.n) : 0,
    aovAll: all.n ? Math.round(all.sum / all.n) : 0,
    buyers: buyerIds.length,
    repeat: repeatBuyers,
    repeatPct: buyerIds.length ? Math.round(repeatBuyers * 100 / buyerIds.length) : 0
  };
  var funnel = null;
  try { funnel = eventsFunnel_(ss, from30, m30.n); } catch (err) { console.warn('funnel: ' + err); }

  if (write) {
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      var out = ss.getSheetByName(SHEET_STATS) || ss.insertSheet(SHEET_STATS);
      out.clearContents();
      var grid = [
        ['Оновлено: ' + Utilities.formatDate(now, tz, 'dd.MM.yyyy HH:mm') + '. Аркуш створюється автоматично, руками не редагувати.', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['За 30 днів: замовлень ' + m30.n + ', сума ' + m30.sum + ' ₴. За весь час: замовлень ' + all.n + ', сума ' + all.sum + ' ₴.', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['Середній чек: ' + kpi.aov30 + ' ₴ за 30 днів, ' + kpi.aovAll + ' ₴ за весь час. Покупців: ' + kpi.buyers + ', з повторними замовленнями: ' + kpi.repeat + ' (' + kpi.repeatPct + '%).' +
          (funnel ? ' Воронка за 30 днів (сесії): відкрили ' + funnel.open + ' → дивилися товар ' + funnel.view + ' → додали в кошик ' + funnel.add + ' → почали оформлення ' + funnel.checkout + ' → замовлень ' + funnel.order + '.' : ''),
          '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['ПО ДНЯХ', '', '', '', '', 'ТОВАРИ ЗА 30 ДНІВ', '', '', '', '', '', 'ТОВАРИ ЗА ВЕСЬ ЧАС', '', '', '', ''],
        ['Дата', 'Замовлень', 'Сума, ₴', 'Середній чек, ₴', '', 'Товар', 'Штук/упаковок', 'Вага, кг', 'Сума, ₴', 'У замовленнях', '', 'Товар', 'Штук/упаковок', 'Вага, кг', 'Сума, ₴', 'У замовленнях']
      ];
      var n = Math.max(dayList.length, p30.length, pAll.length);
      for (var i = 0; i < n; i++) {
        var d = dayList[i], a = p30[i], b = pAll[i];
        grid.push([
          d ? d.d.split('-').reverse().join('.') : '', d ? d.n : '', d ? d.sum : '', d ? Math.round(d.sum / d.n) : '', '',
          a ? safeCell_(a.name) : '', a ? a.q : '', a ? (a.kg || '') : '', a ? a.sum : '', a ? a.n : '', '',
          b ? safeCell_(b.name) : '', b ? b.q : '', b ? (b.kg || '') : '', b ? b.sum : '', b ? b.n : ''
        ]);
      }
      out.getRange(1, 1, grid.length, 16).setValues(grid);
      out.getRange(4, 1, 2, 16).setFontWeight('bold');
      out.setFrozenRows(5);
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }
  return { ok: true, all: all, m30: m30, days: dayList.slice(0, 30), products: p30.slice(0, 20), kpi: kpi, funnel: funnel };
}


/* ======================================================================== */
/* ЭТАП 7: аналитика, «сообщить о появлении», напоминания                     */
/* ======================================================================== */

/* ------------------------------ Аналитика поведения ------------------------------ */
/*
 * Витрина присылает пачку событий (action: 'ev'): что открыли, что смотрели, что положили в корзину.
 * Пишем в лист «Події». Считаем только подписанные Telegram сессии; действия админов не учитываются.
 * Из этого листа статистика строит воронку: відкрили → дивилися товар → додали в кошик → оформлення → замовлення.
 */
var SHEET_EVENTS = 'Події';
var EVENT_HEADERS = ['Час', 'Користувач', 'Сесія', 'Подія', 'Товар', 'Значення'];
var EVENT_NAMES = ['open', 'view', 'add', 'cart', 'checkout', 'order', 'search', 'search0', 'fav', 'repeat', 'share', 'notify', 'mail', 'src'];
var MAX_EVENTS_PER_HOUR = 400;
var MAX_EV_REQUESTS_PER_HOUR = 300; // запросов ev в час с одного пользователя (честная витрина шлёт до 180)
var EVENTS_KEEP_ROWS = 20000;

function handleEvents_(body) {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };
  var user = body.initData ? verifyInitData_(String(body.initData), token) : null;
  if (!user) return { ok: false, error: 'bad_auth' };
  var uid = String(user.id);
  var cacheQ = CacheService.getScriptCache();
  var reqUsed = parseInt(cacheQ.get('evq_' + uid), 10) || 0;
  if (reqUsed >= MAX_EV_REQUESTS_PER_HOUR) return { ok: true, n: 0 }; // один человек не забивает буфер для всех
  cacheQ.put('evq_' + uid, String(reqUsed + 1), 3600);
  var fast = typeof fastMode_ === 'function' && fastMode_(); // выпуск 9Б, б7.2: события и отметка клиента копятся в кэше, лист пишет flushJob раз в минуту
  var rec = null;
  // Лист «Клієнти»: открытие магазина. Пишется не чаще раза в несколько часов на человека.
  // Источник (?startapp=qr1): событие «src». Метка проверяется; ID товара, ref_, adm_, rec… — не метки.
  var idSet = null, idSetKnown = false;
  function srcOf(ev) {
    if (!idSetKnown) { idSet = catalogIdSet_(); idSetKnown = true; }
    return srcLabel_(ev && ev.v, idSet, true);
  }
  var firstSrc = '';
  if (Array.isArray(body.events)) {
    body.events.slice(0, 40).some(function (ev) { if (ev && ev.e === 'src') firstSrc = srcOf(ev); return !!firstSrc; });
  }
  if (Array.isArray(body.events) && (firstSrc || body.events.some(function (ev) { return ev && ev.e === 'open'; }))) {
    if (fast) rec = touchPrep_(user, undefined, false, firstSrc);
    else touchClient_(user, undefined, false, firstSrc);
  }
  if (adminAccess_(uid, props)) {
    if (rec && !bufferPush_({ c: rec })) touchUndo_(rec);
    return { ok: true, n: 0 };
  }
  var list = Array.isArray(body.events) ? body.events.slice(0, 40) : [];
  if (!list.length) {
    if (rec && !bufferPush_({ c: rec })) touchUndo_(rec);
    return { ok: true, n: 0 };
  }

  var cache = CacheService.getScriptCache();
  var used = parseInt(cache.get('ev_' + uid), 10) || 0;
  if (used >= MAX_EVENTS_PER_HOUR && rec && !bufferPush_({ c: rec })) touchUndo_(rec);
  if (used >= MAX_EVENTS_PER_HOUR) return { ok: true, n: 0 };
  cache.put('ev_' + uid, String(used + list.length), 3600);

  var sid = String(body.sid || '').replace(/[^\w-]/g, '').slice(0, 24);
  var now = Date.now();
  var rows = [];
  list.forEach(function (ev) {
    var name = String((ev && ev.e) || '');
    if (EVENT_NAMES.indexOf(name) < 0) return;
    var t = Number(ev.t);
    var when = t > now - 24 * 3600 * 1000 && t <= now + 60000 ? new Date(t) : new Date(now);
    if (name === 'src') { // значение — только проверенная метка, id не пишем
      var label = srcOf(ev);
      if (!label) return;
      rows.push([when, uid, sid, name, '', safeCell_(label)]);
      return;
    }
    rows.push([when, uid, sid, name, safeCell_(clean_(ev.id, 32)), safeCell_(clean_(ev.v, 60))]);
  });
  if (!rows.length) {
    if (rec && !bufferPush_({ c: rec })) touchUndo_(rec);
    return { ok: true, n: 0 };
  }

  if (fast) { // быстрый режим: в кэш одной пачкой (событие может быть отброшено при переполнении — счётчик потерь), без блокировки скрипта
    var batch = { e: rows.map(function (r) { return [r[0].getTime(), r[1], r[2], r[3], r[4], r[5]]; }) };
    if (rec) batch.c = rec;
    if (bufferPush_(batch)) return { ok: true, n: rows.length };
    if (rec) touchUndo_(rec);
    return { ok: true, n: 0 };
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    writeEventRows_(rows);
  } finally {
    lock.releaseLock();
  }
  return { ok: true, n: rows.length };
}

/**
 * Источники за 7 и 14 дней: открытия (уникальные пользователи по событию «src») и заказы с меткой в колонке «Джерело клієнта»
 * (без тестовых, отменённых и «немає в наявності»). Нет колонки или данных — пустой массив. Только метки и числа.
 */
function sourcesStats_(ss) {
  if (typeof flushBeforeStats_ === 'function') flushBeforeStats_(); // быстрый режим: сначала дописываем буфер (если блокировка свободна)
  var now = Date.now(), d7 = now - 7 * 24 * 3600 * 1000, d14 = now - 14 * 24 * 3600 * 1000;
  var map = {};
  function item(src) { return map[src] || (map[src] = { src: src, u7: {}, u14: {}, ord7: 0, ord14: 0 }); }
  function isDate(v) { return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()); }
  var ev = ss.getSheetByName(SHEET_EVENTS);
  if (ev && ev.getLastRow() > 1) {
    ev.getRange(2, 1, ev.getLastRow() - 1, EVENT_HEADERS.length).getValues().forEach(function (row) {
      if (String(row[3]) !== 'src' || !isDate(row[0])) return;
      var t = row[0].getTime(), label = srcLabel_(String(row[5]).replace(/^'/, ''), null);
      if (!label || t < d14) return;
      var x = item(label);
      x.u14[String(row[1])] = true;
      if (t >= d7) x.u7[String(row[1])] = true;
    });
  }
  var sheet = ss.getSheetByName(SHEET_ORDERS);
  if (sheet && sheet.getLastRow() > 1) {
    var col = orderCols_(sheet);
    if (col.srcClient >= 0) {
      sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues().forEach(function (row) {
        if (!cell_(row, col.num)) return;
        var status = cell_(row, col.status) || STATUS_NEW;
        if (cell_(row, col.source).indexOf('test') >= 0 || status === 'немає в наявності' || status === 'скасовано') return;
        var label = srcLabel_(cell_(row, col.srcClient).replace(/^'/, ''), null);
        var d = col.date >= 0 ? row[col.date] : '';
        if (!label || !isDate(d) || d.getTime() < d14) return;
        var x = item(label);
        x.ord14++;
        if (d.getTime() >= d7) x.ord7++;
      });
    }
  }
  return Object.keys(map).map(function (k) {
    var x = map[k];
    return { src: x.src, open7: Object.keys(x.u7).length, open14: Object.keys(x.u14).length, ord7: x.ord7, ord14: x.ord14 };
  }).sort(function (a, b) { return (b.open14 - a.open14) || (b.ord14 - a.ord14) || (a.src < b.src ? -1 : 1); }).slice(0, 30);
}

function ensureEventsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_EVENTS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_EVENTS);
    sheet.getRange(1, 1, 1, EVENT_HEADERS.length).setValues([EVENT_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('dd.MM.yyyy HH:mm');
  }
  return sheet;
}

/**
 * Воронка за период: в скольких сессиях было каждое действие. Плюс поисковые запросы без результата
 * и самые просматриваемые товары — подсказка, чего не хватает в ассортименте и что стоит показать выше.
 */
function eventsFunnel_(ss, fromMs, orders) {
  if (typeof flushBeforeStats_ === 'function') flushBeforeStats_();
  var sheet = ss.getSheetByName(SHEET_EVENTS);
  if (!sheet || sheet.getLastRow() < 2) return null;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, EVENT_HEADERS.length).getValues();
  var steps = { open: {}, view: {}, add: {}, checkout: {} };
  var users = {}, zero = {}, viewed = {};
  values.forEach(function (row) {
    var when = row[0];
    if (Object.prototype.toString.call(when) !== '[object Date]' || when.getTime() < fromMs) return;
    var uid = String(row[1]), session = uid + '|' + String(row[2]), name = String(row[3]);
    users[uid] = true;
    steps.open[session] = true; // любое событие означает, что магазин открывали
    if (steps[name]) steps[name][session] = true;
    if (name === 'add') steps.view[session] = true;
    if (name === 'checkout') steps.add[session] = true;
    if (name === 'search0') { var q = String(row[5]).toLowerCase(); if (q) zero[q] = (zero[q] || 0) + 1; }
    if (name === 'view') { var id = String(row[4]); if (id) viewed[id] = (viewed[id] || 0) + 1; }
  });
  function size(o) { return Object.keys(o).length; }
  function topList(map, n) {
    return Object.keys(map).map(function (k) { return { k: k, n: map[k] }; })
      .sort(function (a, b) { return b.n - a.n; }).slice(0, n);
  }
  var names = {};
  try { JSON.parse(getCatalogJson_()).products.forEach(function (p) { names[p.id] = p.ua; }); } catch (err) { /* без названий */ }
  var open = size(steps.open);
  return {
    users: size(users), open: open, view: size(steps.view), add: size(steps.add), checkout: size(steps.checkout),
    order: orders, cr: open ? Math.round(orders * 1000 / open) / 10 : 0,
    zero: topList(zero, 10).map(function (x) { return { q: x.k, n: x.n }; }),
    viewed: topList(viewed, 10).map(function (x) { return { id: x.k, name: names[x.k] || x.k, n: x.n }; })
  };
}

/* ------------------------------ «Повідомити, коли з'явиться» ------------------------------ */

var SHEET_SUBS = 'Підписки';
var SUB_HEADERS = ['Дата', 'Telegram user id', 'Товар', 'Мова', 'Статус'];
var SUB_WAIT = 'чекає';
var SUB_REMIND = 'REMIND'; // строка-отказ от напоминаний: Товар = REMIND, Статус = стоп
var MAX_SUBS_PER_USER = 20;

function ensureSubsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_SUBS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_SUBS);
    sheet.getRange(1, 1, 1, SUB_HEADERS.length).setValues([SUB_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('dd.MM.yyyy HH:mm');
  }
  return sheet;
}

/** Клиент нажал «Повідомити, коли з'явиться» у товара, которого нет. */
function handleNotify_(body) {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };
  var user = body.initData ? verifyInitData_(String(body.initData), token) : null;
  if (!user) return { ok: false, error: 'bad_auth' };
  var uid = String(user.id);
  var id = clean_(body.id, 32);
  var product = null;
  JSON.parse(getCatalogJson_()).products.forEach(function (p) { if (p.id === id) product = p; });
  if (!product) return { ok: false, error: 'bad_form' };
  if (product.a) return { ok: true, instock: true };

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = ensureSubsSheet_();
    var mine = 0, dup = false;
    if (sheet.getLastRow() > 1) {
      sheet.getRange(2, 1, sheet.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (row) {
        if (String(row[1]).trim() !== uid || String(row[4]).trim() !== SUB_WAIT) return;
        mine++;
        if (String(row[2]).trim() === id) dup = true;
      });
    }
    if (dup) return { ok: true, dup: true };
    if (mine >= MAX_SUBS_PER_USER) return { ok: false, error: 'rate_limit' };
    sheet.appendRow([new Date(), uid, id, body.lang === 'ru' ? 'ru' : 'ua', SUB_WAIT]);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

/** Пишет всем, кто ждал товар, который снова в наличии. Возвращает число отправленных сообщений. */
function notifyBackInStock_() {
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  var webapp = props.getProperty('WEBAPP_URL');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SUBS);
  if (!token || !sheet || sheet.getLastRow() < 2) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, SUB_HEADERS.length).getValues();
  var waiting = values.some(function (row) { return String(row[4]).trim() === SUB_WAIT; });
  if (!waiting) return 0;
  var byId = {};
  buildCatalog_().products.forEach(function (p) { byId[p.id] = p; });
  var sent = 0;
  for (var r = 0; r < values.length && sent < 60; r++) {
    var row = values[r];
    if (String(row[4]).trim() !== SUB_WAIT) continue;
    var p = byId[String(row[2]).trim()];
    if (!p || !p.a) continue;
    var ru = String(row[3]).trim() === 'ru';
    var msg = { chat_id: String(row[1]).trim(), text: (ru ? '✅ Снова в наличии: ' : '✅ Знову в наявності: ') + ((ru && p.ru) || p.ua) };
    if (/^https:\/\//.test(webapp || '')) {
      msg.reply_markup = { inline_keyboard: [[{ text: ru ? '🛒 Открыть товар' : '🛒 Відкрити товар',
        web_app: { url: webapp + (webapp.indexOf('?') < 0 ? '?' : '&') + 'p=' + encodeURIComponent(p.id) } }]] };
    }
    var res = tg_(token, 'sendMessage', msg);
    sheet.getRange(r + 2, 5).setValue(res.ok ? 'надіслано' : 'не доставлено');
    sent++;
  }
  return sent;
}

function menuNotifyStock() {
  var n = notifyBackInStock_();
  SpreadsheetApp.getUi().alert('Надіслано повідомлень: ' + n + '.');
}

/* ------------------------------ Напоминание о повторном заказе ------------------------------ */

/** Клиенты, которые нажали «Більше не нагадувати». */
function reminderStops_() {
  var stops = {};
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SUBS);
  if (!sheet || sheet.getLastRow() < 2) return stops;
  sheet.getRange(2, 1, sheet.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (row) {
    if (String(row[2]).trim() === SUB_REMIND) stops[String(row[1]).trim()] = true;
  });
  return stops;
}

function stopReminders_(uid) {
  if (!/^\d+$/.test(String(uid))) return;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (reminderStops_()[String(uid)]) return;
    ensureSubsSheet_().appendRow([new Date(), String(uid), SUB_REMIND, '', 'стоп']);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Одно напоминание на один выполненный заказ: через remind_days дней, если после него клиент ничего не заказывал.
 * Выключено, пока в настройках remind_days = 0. В сообщении есть кнопка «Більше не нагадувати».
 */
function remindRepeat_() {
  var st = readSettings_();
  var days = Math.round(toNum_(st.remind_days));
  if (!(days >= 7)) return 0;
  if (typeof fuDays_ === 'function' && fuDays_(st.followup2_days, 365) > 0) return 0; // два сообщения после заказа (followup1/2) заменяют это напоминание
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  var webapp = props.getProperty('WEBAPP_URL');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!token || !/^https:\/\//.test(webapp || '') || !sheet || sheet.getLastRow() < 2) return 0;
  var col = orderCols_(sheet);
  if (col.uid < 0 || col.date < 0 || col.svc < 0) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  var last = {}; // uid → последняя по времени строка заказа
  values.forEach(function (row, r) {
    var uid = cell_(row, col.uid);
    var date = row[col.date];
    if (!uid || cell_(row, col.source).indexOf('test') >= 0) return;
    if (Object.prototype.toString.call(date) !== '[object Date]' || isNaN(date.getTime())) return;
    if (!last[uid] || date.getTime() > last[uid].time) last[uid] = { r: r, time: date.getTime(), row: row };
  });
  var stops = reminderStops_();
  var now = Date.now(), day = 24 * 3600 * 1000, sent = 0;
  Object.keys(last).forEach(function (uid) {
    if (sent >= 30 || stops[uid]) return;
    var x = last[uid];
    var age = (now - x.time) / day;
    if (cell_(x.row, col.status) !== 'виконано' || age < days || age >= days + 7) return;
    var svc = {};
    try { svc = JSON.parse(cell_(x.row, col.svc) || '{}') || {}; } catch (err) { svc = {}; }
    if (svc.rm) return;
    var ru = cell_(x.row, col.lang) === 'ru';
    var res = tg_(token, 'sendMessage', {
      chat_id: uid, text: ru ? st.remind_text_ru : st.remind_text_ua,
      reply_markup: { inline_keyboard: [
        [{ text: ru ? '🔁 Повторить заказ' : '🔁 Повторити замовлення', web_app: { url: webapp + (webapp.indexOf('?') < 0 ? '?' : '&') + 'view=orders' } }],
        [{ text: ru ? 'Больше не напоминать' : 'Більше не нагадувати', callback_data: 'nr' }]
      ] }
    });
    svc.rm = 1; // отмечаем в любом случае: второй попытки не будет
    sheet.getRange(x.r + 2, col.svc + 1).setValue(JSON.stringify(svc));
    if (res.ok) { sent++; if (typeof fuMarkSent_ === 'function') fuMarkSent_(uid); } // общая отметка «недавно писали не по заказу»
  });
  return sent;
}

/** Раз в день (триггер из меню PAMIR): сообщения о появлении товаров и напоминания о повторном заказе. */
function dailyJob() {
  try { notifyBackInStock_(); } catch (err) { console.error('daily stock: ' + safeErr_(err, true)); }
  try { if (typeof followupJob_ === 'function') followupJob_(); } catch (err) { console.error('daily followup: ' + safeErr_(err, true)); } // Stage9b2.gs: сообщения после заказа
  try { remindRepeat_(); } catch (err) { console.error('daily remind: ' + safeErr_(err, true)); }
  try { askReviews_(); } catch (err) { console.error('daily reviews: ' + safeErr_(err, true)); }
}

/** Раз в час (тот же пункт меню PAMIR): напоминание о брошенной корзине. */
function hourlyJob() {
  try { if (typeof orderQueueSweep_ === 'function') orderQueueSweep_(); } catch (err) { console.error('hourly order queue: ' + safeErr_(err)); } // Stage9b5.gs: страховка — досылает сообщения о заказах, которые завис в очереди
  try { if (typeof catalogWarm_ === 'function') catalogWarm_(); } catch (err) { console.error('hourly catalog: ' + safeErr_(err)); } // Stage9b4.gs: каталог собирает расписание, а не покупатель
  try { remindCarts_(); } catch (err) { console.error('hourly carts: ' + safeErr_(err, true)); }
  try { if (typeof npTrackJob_ === 'function') npTrackJob_(); } catch (err) { console.error('hourly np track: ' + safeErr_(err, true)); } // Stage9b2.gs: посылка прибыла в отделение
  try { if (typeof npSenderJob_ === 'function') npSenderJob_(); } catch (err) { console.error('hourly np sender: ' + safeErr_(err, true)); } // Stage9b2.gs: Ref-ы отправителя НП через API (раз в 7 дней, при смене настроек и с нарастающей паузой после неудачи: 1 ч, 6 ч, 24 ч)
  try { if (typeof npLongFlush_ === 'function') npLongFlush_(); } catch (err) { console.error('hourly np cache: ' + safeErr_(err, true)); } // Stage9b3.gs: кэш НП в лист «Кеш НП» и чистка (вне блокировки заказа)
  try { if (typeof digestJob_ === 'function') digestJob_(); } catch (err) { console.error('hourly digest: ' + safeErr_(err, true)); } // Stage9b2.gs: утренняя сводка админам
  try { if (typeof errorsJob === 'function') errorsJob(); } catch (err) { console.error('hourly errors: ' + safeErr_(err)); } // сводка ошибок витрины (Stage9b.gs)
}

function menuDailyOff() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyJob' || t.getHandlerFunction() === 'hourlyJob' || t.getHandlerFunction() === 'mailJob') ScriptApp.deleteTrigger(t);
  });
  try { SpreadsheetApp.getUi().alert('Щоденні повідомлення вимкнено.'); } catch (err) { /* запуск из редактора */ }
}

function menuDailyOn() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyJob' || t.getHandlerFunction() === 'hourlyJob' || t.getHandlerFunction() === 'mailJob') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyJob').timeBased().everyDays(1).atHour(11).create();
  ScriptApp.newTrigger('hourlyJob').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('mailJob').timeBased().everyMinutes(10).create(); // рассылка: порции и отложенная отправка
  try {
    SpreadsheetApp.getUi().alert('Готово. Щодня близько 11:00: повідомлення про появу товарів, прохання про відгук і (якщо задано remind_days) нагадування про повторне замовлення. Щогодини: нагадування про покинутий кошик.');
  } catch (err) { /* запуск из редактора */ }
}


/* ======================================================================== */
/* ЭТАП 8, волна 1 · часть 1.8: админы с правами и журнал действий            */
/* ======================================================================== */
/*
 * Кто админ и что ему можно:
 *   1) Владелец — chat id из Script Property OWNER_CHAT_ID (пока свойства нет — первый id из ADMIN_CHAT_IDS).
 *      Его нельзя удалить, понизить или изменить ни из бота, ни из панели, ни строкой в листе.
 *   2) Лист «Адміни»: роль «Адмін» (все права) или «Менеджер» (права — «так» в колонках). Строка без «так»
 *      в колонке «Активний» доступа не даёт.
 *   3) ADMIN_CHAT_IDS — запасной вариант: id оттуда, которых нет в листе, остаются полными админами.
 * Права проверяются на сервере при каждом запросе и каждом нажатии кнопки. Скрытые кнопки в панели — только удобство.
 */

var SHEET_ADMINS = 'Адміни';
var SHEET_LOG = 'Журнал';
var PERMS = [
  ['st', 'Замовлення: статуси'], ['stock', 'Наявність і залишки'], ['photo', 'Фото'], ['text', 'Тексти товарів'],
  ['price', 'Ціни та акції'], ['cats', 'Категорії'], ['stats', 'Статистика'], ['settings', 'Налаштування'],
  ['reviews', 'Відгуки'], ['mail', 'Розсилка'], ['wh', 'Опт'], ['admins', 'Адміни']
];
var ROLE_UA = { owner: 'Власник', admin: 'Адмін', manager: 'Менеджер' };
var ADMIN_NOTIFY_HEAD = 'Отримувати сповіщення про замовлення';
var ADMIN_HEAD = ['Chat id', 'Ім\'я', '@username', 'Роль']
  .concat(PERMS.map(function (p) { return p[1]; }))
  .concat([ADMIN_NOTIFY_HEAD, 'Хто додав', 'Дата', 'Активний']);
var ADMIN_COLS = (function () {
  var spec = { id: ['chat id'], name: ['ім\'я', 'ім’я'], username: ['@username'], role: ['роль'],
    notify: ['отримувати сповіщення'], by: ['хто додав'], date: ['дата'], active: ['активний'] };
  PERMS.forEach(function (p) { spec['p_' + p[0]] = [p[1].toLowerCase()]; });
  return spec;
})();
/** Какое право нужно, чтобы изменить поле товара. */
var PATCH_PERM = { stock: 'stock', qty: 'stock', hidden: 'stock', img: 'photo',
  ua: 'text', ru: 'text', dUa: 'text', dRu: 'text', cat: 'text', cUa: 'text', cRu: 'text', eUa: 'text', eRu: 'text', tags: 'text',
  price: 'price', old: 'price', badge: 'price', end: 'price', wh: 'price', wm: 'price', whn: 'price', packs: 'price', t: 'price' };
var INVITE_TTL_MS = 24 * 3600 * 1000;
var LOG_HEAD = ['Час', 'Хто', 'Chat id', 'Дія', 'Об\'єкт', 'Було', 'Стало'];
var LOG_KEEP_ROWS = 5000;

var adminsMemo_ = null;
var actor_ = null; // кто выполняет текущее действие: { id, name } — попадает в журнал

function ownerId_(props) {
  var own = String(props.getProperty('OWNER_CHAT_ID') || '').trim();
  if (/^\d+$/.test(own)) return own;
  var ids = adminIds_(props).filter(function (s) { return /^\d+$/.test(s); });
  return ids.length ? ids[0] : '';
}

function allPerms_() {
  var o = {};
  PERMS.forEach(function (p) { o[p[0]] = true; });
  return o;
}

function roleCode_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  if (/^(менедж|manager)/.test(s)) return 'manager';
  if (/^(адмін|админ|admin|власн|владел|owner)/.test(s)) return 'admin'; // «Власник» в листе — обычный полный админ
  return '';
}

/** Все админы: владелец, строки листа «Адміни» и запасные id из ADMIN_CHAT_IDS. */
function adminList_(props) {
  if (adminsMemo_) return adminsMemo_;
  props = props || scriptProps_();
  var owner = ownerId_(props);
  var list = [];
  var seen = {};
  var ownerEntry = null;
  if (owner) {
    ownerEntry = { id: owner, name: '', username: '', role: 'owner', perms: allPerms_(), notify: true, active: true, by: '', date: '', src: 'owner' };
    list.push(ownerEntry);
    seen[owner] = true;
  }
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ADMINS);
  if (sheet && sheet.getLastRow() > 1) {
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], ADMIN_COLS);
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      var id = cell_(row, col.id);
      if (!/^-?\d+$/.test(id)) continue;
      if (id === owner) { // строка владельца в листе ничего не меняет, из неё берём только имя
        if (ownerEntry) { ownerEntry.name = cell_(row, col.name); ownerEntry.username = cell_(row, col.username); }
        continue;
      }
      if (seen[id]) continue;
      seen[id] = true;
      var role = roleCode_(cell_(row, col.role));
      var perms = {};
      if (role === 'admin') perms = allPerms_();
      else if (role === 'manager') PERMS.forEach(function (p) { if (isYes_(cell_(row, col['p_' + p[0]]))) perms[p[0]] = true; });
      var date = col.date >= 0 ? row[col.date] : '';
      var isDate = Object.prototype.toString.call(date) === '[object Date]' && !isNaN(date.getTime());
      list.push({ id: id, name: cell_(row, col.name), username: cell_(row, col.username), role: role || 'manager', perms: perms,
        notify: isYes_(cell_(row, col.notify)), active: !!role && isYes_(cell_(row, col.active)), by: cell_(row, col.by),
        date: isDate ? Utilities.formatDate(date, 'Europe/Kiev', 'dd.MM.yyyy') : String(date || ''), src: 'sheet', row: r + 1 });
    }
  }
  adminIds_(props).forEach(function (id) {
    if (seen[id]) return;
    seen[id] = true;
    list.push({ id: id, name: '', username: '', role: 'admin', perms: allPerms_(), notify: true, active: true, by: 'ADMIN_CHAT_IDS', date: '', src: 'prop' });
  });
  adminsMemo_ = list;
  return list;
}

/** Действующий админ с этим id или null. */
function adminAccess_(uid, props) {
  uid = String(uid === null || uid === undefined ? '' : uid);
  if (!uid) return null;
  var found = null;
  adminList_(props).forEach(function (a) { if (a.id === uid && a.active) found = a; });
  return found;
}

/** Кому присылать новые заказы. */
function orderNotifyIds_(props) {
  return adminList_(props).filter(function (a) { return a.active && a.notify; }).map(function (a) { return a.id; });
}

function ensureAdminsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_ADMINS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_ADMINS);
    sheet.getRange(1, 1, 1, ADMIN_HEAD.length).setValues([ADMIN_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('@');
  }
  return sheet;
}

/** Записывает (или обновляет) строку админа. e: { id, name, username, role, perms, notify, by, active } */
function writeAdminRow_(e) {
  var sheet = ensureAdminsSheet_();
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], ADMIN_COLS);
  var r = -1;
  for (var i = 1; i < values.length; i++) if (cell_(values[i], col.id) === String(e.id)) { r = i; break; }
  var isNew = r < 0;
  if (isNew) {
    var blank = [];
    for (var b = 0; b < Math.max(sheet.getLastColumn(), ADMIN_HEAD.length); b++) blank.push('');
    blank[col.id] = '\'' + e.id;
    sheet.appendRow(blank);
    r = sheet.getLastRow() - 1;
  }
  function set(key, value) { if (col[key] >= 0) sheet.getRange(r + 1, col[key] + 1).setValue(value); }
  if (e.name !== undefined && (isNew || e.name)) set('name', safeCell_(clean_(e.name, 60)));
  if (e.username !== undefined && (isNew || e.username)) set('username', safeCell_(clean_(e.username, 40)));
  set('role', ROLE_UA[e.role === 'admin' ? 'admin' : 'manager']);
  PERMS.forEach(function (p) { set('p_' + p[0], e.role === 'admin' || e.perms[p[0]] ? 'так' : ''); });
  set('notify', e.notify ? 'так' : '');
  if (isNew) { set('by', safeCell_(clean_(e.by || '', 80))); set('date', new Date()); }
  set('active', e.active ? 'так' : '');
  SpreadsheetApp.flush();
  adminsMemo_ = null;
}

/* ------------------------------ Журнал действий ------------------------------ */

/**
 * Запись в «Журнал». Внутри запроса панели или бота (doPost) записи копятся в logBuffer_ и пишутся одним разом
 * в самом конце — flushLog_(). Вне запроса (меню, триггеры) строка пишется сразу, как раньше.
 */
var logBuffer_ = null;
function logAction_(action, object, was, now) {
  function txt(v) { return safeCell_(clean_(v === null || v === undefined ? '' : v, 300)); }
  var row = [new Date(), txt(actor_ ? actor_.name : 'система'), actor_ ? '\'' + actor_.id : '', txt(action), txt(object), txt(was), txt(now)];
  if (logBuffer_) logBuffer_.push(row); else writeLogRows_([row]);
}

function flushLog_() {
  var rows = logBuffer_;
  logBuffer_ = null;
  if (rows && rows.length) writeLogRows_(rows);
}

function writeLogRows_(rows) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_LOG);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_LOG);
      sheet.getRange(1, 1, 1, LOG_HEAD.length).setValues([LOG_HEAD]).setFontWeight('bold');
      sheet.setFrozenRows(1);
      sheet.getRange('A:A').setNumberFormat('dd.MM.yyyy HH:mm');
    }
    var batched = false;
    if (rows.length > 1) { // несколько строк — одной записью; под блокировкой, чтобы два запроса не заняли одни и те же строки
      var lock = LockService.getScriptLock();
      if (lock.tryLock(10000)) {
        try {
          sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, LOG_HEAD.length).setValues(rows);
          batched = true;
        } finally {
          lock.releaseLock();
        }
      }
    }
    if (!batched) rows.forEach(function (row) { sheet.appendRow(row); });
    if (Math.random() < 0.05) { // журнал не растёт бесконечно; проверять длину при каждой записи незачем
      var extra = sheet.getLastRow() - 1 - LOG_KEEP_ROWS;
      if (extra > 500) sheet.deleteRows(2, extra);
    }
  } catch (err) {
    console.error('log: ' + safeErr_(err, true));
  }
}

function listLog_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, rows: [] };
  var last = sheet.getLastRow();
  var n = Math.min(150, last - 1);
  var values = sheet.getRange(last - n + 1, 1, n, LOG_HEAD.length).getValues();
  var rows = [];
  for (var r = values.length - 1; r >= 0; r--) {
    var d = values[r][0];
    var isDate = Object.prototype.toString.call(d) === '[object Date]' && !isNaN(d.getTime());
    rows.push({ t: isDate ? Utilities.formatDate(d, 'Europe/Kiev', 'dd.MM HH:mm') : String(d || ''), who: String(values[r][1] || ''),
      act: String(values[r][3] || ''), obj: String(values[r][4] || ''), was: String(values[r][5] || ''), now: String(values[r][6] || '') });
  }
  return { ok: true, rows: rows };
}

/** Что изменилось в товаре: сравниваем то, что видит панель, до и после. */
var PRODUCT_LOG_NAMES = { cat: 'категорія', ua: 'назва (UA)', ru: 'назва (RU)', t: 'тип', packs: 'фасування', price: 'ціна', stock: 'наявність',
  hidden: 'приховано', img: 'фото', dUa: 'опис (UA)', dRu: 'опис (RU)', wh: 'опт ціна', wm: 'опт мін. обсяг', badge: 'бейдж', old: 'стара ціна',
  qty: 'залишок', end: 'акція до', cUa: 'склад (UA)', cRu: 'состав (RU)', whn: 'опт мін, кг', eUa: 'як їсти (UA)', eRu: 'как есть (RU)', tags: 'теги' };
function logProductDiff_(before, after) {
  Object.keys(PRODUCT_LOG_NAMES).forEach(function (k) {
    var a = before ? before[k] : '', b = after[k];
    if (String(a === undefined ? '' : a) === String(b === undefined ? '' : b)) return;
    if (k === 'stock') { a = a ? 'є' : 'немає'; b = b ? 'є' : 'немає'; }
    if (k === 'hidden') { a = a ? 'так' : 'ні'; b = b ? 'так' : 'ні'; }
    if (k === 'img') { a = a ? 'було фото' : 'без фото'; b = b ? 'нове фото' : 'без фото'; }
    logAction_('Товар: ' + PRODUCT_LOG_NAMES[k], after.id + ' ' + after.ua, before ? a : '', b);
  });
}

/* ------------------------------ Управление админами ------------------------------ */

function publicAdmin_(a) {
  return { id: a.id, name: a.name, username: a.username, role: a.role, perms: Object.keys(a.perms), notify: !!a.notify,
    active: !!a.active, by: a.by, date: a.date, src: a.src };
}

function listAdmins_(props) {
  var invites = readInvites_(props);
  var waiting = [];
  Object.keys(invites).forEach(function (code) {
    var x = invites[code];
    waiting.push({ role: x.role, perms: x.perms, by: x.byName, name: x.name || '', state: x.uid ? 'wait' : 'new',
      left: Math.max(0, Math.round((x.exp - Date.now()) / 3600000)) });
  });
  var propIds = adminIds_(props);
  var admins = adminList_(props).map(function (a) {
    var x = publicAdmin_(a);
    if (propIds.indexOf(a.id) >= 0) x.inProps = true; // chat id записан в ADMIN_CHAT_IDS: доступ не пропадёт, пока его не уберут оттуда
    return x;
  });
  return { ok: true, admins: admins, invites: waiting, permList: PERMS };
}

function readInvites_(props) {
  var all = {};
  // приглашения меняются по схеме «прочитал → изменил → записал», поэтому читаются свежими, мимо памяти запроса
  try { all = JSON.parse(propRead_(props, 'ADMIN_INVITES', true) || '{}') || {}; } catch (err) { all = {}; }
  var now = Date.now();
  Object.keys(all).forEach(function (code) { if (!(all[code].exp > now)) delete all[code]; });
  return all;
}

function saveInvites_(props, all) {
  props.setProperty('ADMIN_INVITES', JSON.stringify(all));
}

function cleanPerms_(list) {
  var out = {};
  (Array.isArray(list) ? list : []).forEach(function (k) {
    PERMS.forEach(function (p) { if (p[0] === String(k)) out[p[0]] = true; });
  });
  return out;
}

/** Можно ли этому админу выдать такую роль и такие права. Нельзя выдать то, чего нет у самого. */
function canGrant_(me, role, perms) {
  if (me.role === 'owner') return true;
  if (role === 'admin') return me.role === 'admin';
  return Object.keys(perms).every(function (k) { return me.perms[k]; });
}

function notifyOwner_(props, token, text) {
  var owner = ownerId_(props);
  if (!owner || (actor_ && actor_.id === owner)) return; // свои действия владельцу не пересказываем
  tg_(token, 'sendMessage', { chat_id: owner, text: '🛡 ' + text });
}

function permsText_(role, perms) {
  if (role === 'admin') return ROLE_UA.admin + ' (усі права)';
  var names = PERMS.filter(function (p) { return perms[p[0]]; }).map(function (p) { return p[1]; });
  return ROLE_UA.manager + ': ' + (names.length ? names.join(', ') : 'лише перегляд замовлень');
}

/** «Додати адміна»: одноразовая ссылка на 24 часа. Прав у приглашённого нет, пока пригласивший не подтвердит. */
function inviteAdmin_(me, body, props) {
  var role = body.role === 'admin' ? 'admin' : 'manager';
  var perms = role === 'admin' ? allPerms_() : cleanPerms_(body.perms);
  if (!canGrant_(me, role, perms)) return { ok: false, error: 'no_perm', need: 'grant' };
  var all = readInvites_(props);
  if (Object.keys(all).length >= 20) return { ok: false, error: 'too_many' };
  var code = Utilities.getUuid().replace(/-/g, '').slice(0, 20);
  all[code] = { role: role, perms: Object.keys(perms), notify: body.notify !== false, by: me.id, byName: actor_ ? actor_.name : '', exp: Date.now() + INVITE_TTL_MS };
  saveInvites_(props, all);
  logAction_('Адміни: запрошення', permsText_(role, perms), '', 'посилання на 24 год');
  return { ok: true, code: 'adm_' + code, hours: 24 };
}

/** Изменение роли, прав, уведомлений или отключение админа. body: { id, role, perms, notify, active } */
function saveAdmin_(me, body, props, token) {
  var id = String(body.id || '');
  var target = null;
  adminList_(props).forEach(function (a) { if (a.id === id) target = a; });
  if (!target) return { ok: false, error: 'not_found' };
  if (target.role === 'owner') return { ok: false, error: 'owner_locked' };
  if (target.id === me.id) return { ok: false, error: 'self' };
  // Полных админов меняет и удаляет только владелец.
  if (target.role === 'admin' && target.active && me.role !== 'owner') return { ok: false, error: 'owner_only' };
  var role = body.role === undefined ? target.role : (body.role === 'admin' ? 'admin' : 'manager');
  var perms = role === 'admin' ? allPerms_() : (body.perms === undefined ? (target.role === 'admin' ? {} : target.perms) : cleanPerms_(body.perms));
  var active = body.active === undefined ? target.active : !!body.active;
  var notify = body.notify === undefined ? target.notify : !!body.notify;
  if (me.role !== 'owner') {
    if (role === 'admin' && me.role !== 'admin') return { ok: false, error: 'no_perm', need: 'grant' };
    // Трогать (выдавать и забирать) можно только те права, которые есть у самого.
    var before = target.active ? target.perms : {};
    var touched = PERMS.some(function (p) { return !!before[p[0]] !== !!(active && perms[p[0]]) && !me.perms[p[0]]; });
    if (touched) return { ok: false, error: 'no_perm', need: 'grant' };
  }
  var was = target.active ? permsText_(target.role, target.perms) + (target.notify ? '' : ' · без сповіщень') : 'вимкнено';
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    writeAdminRow_({ id: id, name: target.name, username: target.username, role: role, perms: perms, notify: notify, active: active,
      by: actor_ ? actor_.name : '' });
  } finally {
    lock.releaseLock();
  }
  var now = active ? permsText_(role, perms) + (notify ? '' : ' · без сповіщень') : 'вимкнено';
  var label = (target.name || 'id ' + id) + (target.username ? ' ' + target.username : '');
  logAction_(active ? 'Адміни: зміна прав' : 'Адміни: вимкнено', label, was, now);
  notifyOwner_(props, token, (actor_ ? actor_.name : 'Адмін') + ' змінив права: ' + label + '\nБуло: ' + was + '\nСтало: ' + now);
  if (!active || !target.active) setAdminCommands_(token, id, active);
  return listAdmins_(props);
}

/** Команда /admin в меню чата появляется у админа и исчезает у отключённого. */
function setAdminCommands_(token, chatId, on) {
  if (on) {
    tg_(token, 'setMyCommands', { scope: { type: 'chat', chat_id: chatId }, commands: [
      { command: 'start', description: 'Відкрити магазин' },
      { command: 'admin', description: 'Адмін-панель: замовлення і товари' },
      { command: 'id', description: 'Показати мій chat id' }] });
  } else {
    tg_(token, 'deleteMyCommands', { scope: { type: 'chat', chat_id: chatId } });
  }
}

/** Человек открыл ссылку-приглашение: привязываем его аккаунт и спрашиваем пригласившего. */
function handleAdminInvite_(msg, code, token, props) {
  var uid = String(msg.chat.id);
  var ru = String((msg.from && msg.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
  function say(ua, r) { tg_(token, 'sendMessage', { chat_id: uid, text: ru ? r : ua }); }
  if (adminAccess_(uid, props)) { say('Ви вже маєте доступ до адмін-панелі. Команда: /admin', 'У вас уже есть доступ к админ-панели. Команда: /admin'); return; }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var inv;
  try {
    var all = readInvites_(props);
    inv = all[code];
    if (!inv || (inv.uid && inv.uid !== uid)) {
      say('Посилання недійсне або вже використане. Попросіть нове.', 'Ссылка недействительна или уже использована. Попросите новую.');
      return;
    }
    if (inv.uid === uid) { say('Запит уже надіслано. Чекаємо підтвердження.', 'Запрос уже отправлен. Ждём подтверждения.'); return; }
    inv.uid = uid;
    inv.name = clean_(((msg.from && msg.from.first_name) || '') + ' ' + ((msg.from && msg.from.last_name) || ''), 60);
    inv.username = msg.from && msg.from.username ? '@' + msg.from.username : '';
    saveInvites_(props, all);
  } finally {
    lock.releaseLock();
  }
  say('Запит на доступ надіслано. Щойно його підтвердять, я напишу вам сюди.', 'Запрос на доступ отправлен. Как только его подтвердят, я напишу вам сюда.');
  var who = escHtml_(inv.name || 'Без імені') + (inv.username ? ' (' + escHtml_(inv.username) + ')' : '') + ', id ' + uid;
  var res = tg_(token, 'sendMessage', { chat_id: inv.by, parse_mode: 'HTML',
    text: '🛡 <b>Запит на доступ до адмін-панелі</b>\n' + who + '\n' + escHtml_(permsText_(inv.role, cleanPerms_(inv.perms))) +
      '\n\nПідтверджуйте, лише якщо це та людина, якій ви надсилали посилання.',
    reply_markup: { inline_keyboard: [[{ text: '✅ Підтвердити', callback_data: 'ai:' + code + ':y' }, { text: '❌ Відхилити', callback_data: 'ai:' + code + ':n' }]] } });
  if (!res.ok) console.error('invite: не доставлено пригласившему ' + inv.by + ': ' + res.description);
}

/** Пригласивший (или владелец) нажал «Підтвердити / Відхилити». Возвращает текст для всплывающего ответа. */
function resolveAdminInvite_(cq, code, yes, token, props) {
  var fromId = String(cq.from && cq.from.id);
  var me = adminAccess_(fromId, props);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var inv, note;
  try {
    var all = readInvites_(props);
    inv = all[code];
    if (!inv || !inv.uid) return 'Запит уже неактуальний';
    if (!me || (fromId !== inv.by && me.role !== 'owner')) return 'Немає доступу';
    actor_ = { id: fromId, name: clean_((cq.from && cq.from.first_name) || me.name || '', 60) };
    var perms = cleanPerms_(inv.perms);
    if (yes && (!me.perms.admins || !canGrant_(me, inv.role, perms))) return 'У вас уже немає права видавати такий доступ';
    delete all[code];
    saveInvites_(props, all);
    var label = (inv.name || 'id ' + inv.uid) + (inv.username ? ' ' + inv.username : '');
    if (yes) {
      writeAdminRow_({ id: inv.uid, name: inv.name, username: inv.username, role: inv.role, perms: perms, notify: inv.notify !== false, active: true, by: actor_.name });
      logAction_('Адміни: додано', label, '', permsText_(inv.role, perms));
      note = '✅ Доступ надано: ' + label;
    } else {
      logAction_('Адміни: запит відхилено', label, '', '');
      note = '❌ Запит відхилено: ' + label;
    }
  } finally {
    lock.releaseLock();
  }
  if (yes) {
    setAdminCommands_(token, inv.uid, true);
    tg_(token, 'sendMessage', { chat_id: inv.uid, text: '✅ Доступ до адмін-панелі PAMIR надано. Команда: /admin' });
    notifyOwner_(props, token, actor_.name + ' додав адміна: ' + (inv.name || '') + ' ' + (inv.username || '') + ', id ' + inv.uid + '\n' + permsText_(inv.role, cleanPerms_(inv.perms)));
  } else {
    tg_(token, 'sendMessage', { chat_id: inv.uid, text: 'Запит на доступ відхилено.' });
  }
  if (cq.message && cq.message.chat) {
    tg_(token, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: note });
  }
  return yes ? 'Доступ надано' : 'Відхилено';
}

/* ======================================================================== */
/* ЭТАП 8, волна 1 · часть 1.1: приветствие бота                              */
/* ======================================================================== */

function appUrl_(webapp, query) {
  return webapp + (webapp.indexOf('?') < 0 ? '?' : '&') + query;
}

/** Папка витрины (со слэшем на конце) — рядом с index.html лежит картинка приветствия welcome.jpg. */
function webappBase_(webapp) {
  var base = String(webapp || '').split('?')[0].split('#')[0];
  return base.replace(/[^\/]*$/, '');
}

/** {name} / {ім’я} / {имя} → имя из Telegram. Если имени нет, обращение убирается вместе с запятой. */
function fillName_(text, name) {
  var re = /\{\s*(name|ім['’ʼ]я|имя)\s*\}/gi;
  if (name) return String(text).replace(re, name);
  return String(text).replace(/,?\s*\{\s*(name|ім['’ʼ]я|имя)\s*\}/gi, '');
}

/** Настройка «contact» → ссылка для кнопки «Написати нам» или пустая строка. */
function contactUrl_(st) {
  var c = String(st.contact || '').trim();
  if (/^https:\/\/t\.me\/[\w+\/]+$/i.test(c)) return c;
  if (/^@?[A-Za-z][A-Za-z0-9_]{3,31}$/.test(c)) return 'https://t.me/' + c.replace(/^@/, '');
  var phone = c.replace(/[\s()-]/g, '');
  if (/^\+\d{10,15}$/.test(phone)) return 'https://t.me/' + phone;
  return '';
}

/** Есть ли у клиента хотя бы один настоящий (не тестовый, не отменённый) заказ. */
function hasOrders_(uid) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!sheet || sheet.getLastRow() < 2) return false;
  var col = orderCols_(sheet);
  if (col.uid < 0) return false;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  return values.some(function (row) {
    if (String(row[col.uid]).trim() !== String(uid)) return false;
    var status = cell_(row, col.status);
    return cell_(row, col.source).indexOf('test') < 0 && status !== 'скасовано' && status !== 'немає в наявності';
  });
}

function sendWelcome_(msg, token, props, ru) {
  var st = readSettings_();
  var chatId = msg.chat.id;
  var webapp = props.getProperty('WEBAPP_URL');
  var hasApp = /^https:\/\//.test(webapp || '');
  var name = clean_((msg.from && msg.from.first_name) || '', 40);
  var back = false;
  try { back = hasOrders_(chatId); } catch (err) { console.error('welcome: ' + err); }
  var text = fillName_(back ? (ru ? st.greeting_back_ru : st.greeting_back_ua) : (ru ? st.greeting_ru : st.greeting_ua), name);
  var kb = [];
  if (hasApp) kb.push([{ text: ru ? '🛒 Открыть магазин' : '🛒 Відкрити магазин', web_app: { url: webapp } }]);
  if (hasApp && back) kb.push([{ text: ru ? '🔁 Повторить привычное' : '🔁 Повторити звичне', web_app: { url: appUrl_(webapp, 'view=orders&repeat=last') } }]);
  kb.push([{ text: ru ? '📍 Наши точки на рынке' : '📍 Наші точки на ринку', callback_data: 'm:pts' },
    { text: '🍑 Наша курага', callback_data: 'm:apr' }]);
  var last = [{ text: ru ? '💼 Для бизнеса (опт)' : '💼 Для бізнесу (опт)', callback_data: 'm:biz' }];
  var contact = contactUrl_(st);
  if (contact) last.push({ text: ru ? '✍️ Написать нам' : '✍️ Написати нам', url: contact });
  kb.push(last);
  var markup = { inline_keyboard: kb };
  // Видеокружок — только если в настройках задан его file_id.
  if (st.welcome_video_note) {
    var vn = tg_(token, 'sendVideoNote', { chat_id: chatId, video_note: st.welcome_video_note });
    if (!vn.ok) console.warn('welcome video note: ' + vn.description);
  }
  var photo = st.welcome_photo || (hasApp ? webappBase_(webapp) + 'welcome.jpg' : '');
  var res = photo ? tg_(token, 'sendPhoto', { chat_id: chatId, photo: photo, caption: text.slice(0, 1024), reply_markup: markup }) : { ok: false };
  if (!res.ok) {
    if (photo) console.warn('welcome photo: ' + res.description);
    tg_(token, 'sendMessage', { chat_id: chatId, text: text, reply_markup: markup });
  }
}

/** Кнопки под приветствием: точки, курага, опт. */
function handleMenuCallback_(cq, kind, token, props) {
  var chatId = cq.message && cq.message.chat ? cq.message.chat.id : (cq.from && cq.from.id);
  var ru = String((cq.from && cq.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
  var st = readSettings_();
  var webapp = props.getProperty('WEBAPP_URL');
  var hasApp = /^https:\/\//.test(webapp || '');
  var text = '', kb = [];
  if (kind === 'pts') {
    var pm = pointsMessage_(st, ru, webapp, hasApp);
    text = pm.text; kb = pm.kb;
  } else if (kind === 'apr') {
    var fid = featureIds_(st.feature_id)[0] || '';
    var title = ru ? (st.feature_title_ru || st.feature_title_ua) : (st.feature_title_ua || st.feature_title_ru);
    var body = ru ? (st.feature_text_ru || st.feature_text_ua) : (st.feature_text_ua || st.feature_text_ru);
    text = '🍑 ' + title + '\n\n' + body;
    var found = false;
    if (fid) {
      try { JSON.parse(getCatalogJson_()).products.forEach(function (p) { if (p.id.toUpperCase() === fid) found = true; }); } catch (err) { found = false; }
    }
    if (hasApp) kb.push([{ text: ru ? '🛒 Открыть в магазине' : '🛒 Відкрити в магазині', web_app: { url: found ? appUrl_(webapp, 'p=' + encodeURIComponent(fid)) : webapp } }]);
  } else if (kind === 'biz') {
    if (isWholesaler_(chatId)) { // оптовику — сразу прайс
      sendWhPricelist_(token, chatId, ru);
      return;
    }
    text = '💼 ' + (ru ? st.biz_soon_ru : st.biz_soon_ua);
    if (hasApp) kb.push([{ text: ru ? '📝 Заполнить заявку' : '📝 Заповнити заявку', web_app: { url: appUrl_(webapp, 'view=biz') } }]);
    var contact = contactUrl_(st);
    if (contact) kb.push([{ text: ru ? '✍️ Написать нам' : '✍️ Написати нам', url: contact }]);
  } else {
    return;
  }
  var payload = { chat_id: chatId, text: text };
  if (kb.length) payload.reply_markup = { inline_keyboard: kb };
  tg_(token, 'sendMessage', payload);
}


/* ======================================================================== */
/* ЭТАП 8, волна 1 · части 1.2–1.7: точки, доверие, отзывы, продажи, Нова пошта */
/* ======================================================================== */
/*
 * Новые листы (создаёт setupStage8 — меню PAMIR → «Етап 8: створити листи й колонки»):
 *   «Точки»    точки на рынке: адрес, ряд и место, часы по дням, телефон, карта, фото, видео;
 *   «Відгуки»  отзывы покупателей (создаётся и сам при первом отзыве); на витрину идут только «схвалено»;
 *   «Кошики»   состав корзин для напоминания (создаётся сам), цен в нём нет.
 * Новые необязательные колонки: «Товари» — Сорт, Урожай, Походження, Свіжа поставка, Підказка до ваги,
 *   Подсказка к весу, Ціни фасувань; «Замовлення» — ТТН. Без них всё работает как раньше.
 * Script Property NP_API_KEY (необязательно) включает подсказки городов и отделений Новой почты.
 */

/* ------------------------------ 1.2 Точки на рынке ------------------------------ */

var SHEET_POINTS = 'Точки';
var POINT_HEAD = ['Назва (UA)', 'Название (RU)', 'Адреса (UA)', 'Адрес (RU)', 'Ряд і місце (UA)', 'Ряд и место (RU)',
  'Як знайти (UA)', 'Как найти (RU)', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд', 'Телефон', 'Google Maps (посилання)',
  'Фото (посилання)', 'Відео (посилання)', 'Активна'];
var POINT_COLS = {
  ua: ['назва (ua)', 'назва'], ru: ['название (ru)', 'название'], addrUa: ['адреса (ua)', 'адреса'], addrRu: ['адрес (ru)'],
  placeUa: ['ряд і місце'], placeRu: ['ряд и место'], howUa: ['як знайти'], howRu: ['как найти'],
  d0: ['пн'], d1: ['вт'], d2: ['ср'], d3: ['чт'], d4: ['пт'], d5: ['сб'], d6: ['нд', 'вс'],
  tel: ['телефон'], map: ['google maps', 'мапа', 'карта'], img: ['фото'], video: ['відео', 'видео'], active: ['активна']
};
var MAX_POINTS = 6;

/** «7:00-17:00» → «07:00-17:00»; «вихідний», пусто и всё непонятное → '' (точка в этот день закрыта). */
function hoursCell_(v) {
  var m = String(v === null || v === undefined ? '' : v).match(/(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})/);
  if (!m || +m[1] > 23 || +m[3] > 24 || +m[2] > 59 || +m[4] > 59) return '';
  function two(n) { n = +n; return (n < 10 ? '0' : '') + n; }
  var out = two(m[1]) + ':' + m[2] + '-' + two(m[3]) + ':' + m[4];
  return out.slice(0, 5) < out.slice(6) ? out : '';
}

function httpsUrl_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s.slice(0, 500) : '';
}

/** Точки из листа «Точки» (только активные). Листа нет — пустой список, витрина покажет старый адрес из настроек. */
var pointsMemo_ = null; // лист «Точки» читается один раз за запрос
function readPoints_() {
  if (pointsMemo_) return pointsMemo_;
  pointsMemo_ = readPointsSheet_();
  return pointsMemo_;
}

function readPointsSheet_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_POINTS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], POINT_COLS);
  if (col.ua < 0) return [];
  var out = [];
  for (var r = 1; r < values.length && out.length < MAX_POINTS; r++) {
    var row = values[r];
    var ua = cell_(row, col.ua);
    if (!ua || (col.active >= 0 && !isYes_(cell_(row, col.active)))) continue;
    var addrUa = cell_(row, col.addrUa), placeUa = cell_(row, col.placeUa), howUa = cell_(row, col.howUa);
    var p = { id: 'p' + (r + 1), ua: ua, ru: cell_(row, col.ru) || ua, a: { ua: addrUa, ru: cell_(row, col.addrRu) || addrUa }, h: [] };
    for (var d = 0; d < 7; d++) p.h.push(col['d' + d] >= 0 ? hoursCell_(row[col['d' + d]]) : '');
    if (placeUa) p.pl = { ua: placeUa, ru: cell_(row, col.placeRu) || placeUa };
    if (howUa) p.how = { ua: howUa, ru: cell_(row, col.howRu) || howUa };
    var tel = cell_(row, col.tel).replace(/[^\d+]/g, '');
    if (/^\+?\d{9,15}$/.test(tel)) p.tel = tel;
    var map = httpsUrl_(cell_(row, col.map));
    if (map) p.map = map;
    var img = normalizePhoto_(cell_(row, col.img));
    if (img) p.img = img;
    var video = httpsUrl_(cell_(row, col.video));
    if (video) p.video = video;
    out.push(p);
  }
  return out;
}

function pointByName_(name) {
  var found = null;
  readPoints_().forEach(function (p) { if (p.ua === name) found = p; });
  return found;
}

/** Сейчас в Киеве: день недели (0 — понедельник) и минуты от начала суток. */
function kyivNow_() {
  var s = Utilities.formatDate(new Date(), 'Europe/Kiev', 'yyyy-MM-dd HH:mm');
  var d = s.slice(0, 10).split('-');
  var dow = new Date(Date.UTC(+d[0], +d[1] - 1, +d[2])).getUTCDay();
  return { dow: (dow + 6) % 7, min: (+s.slice(11, 13)) * 60 + (+s.slice(14, 16)) };
}

var DAYS_SHORT = { ua: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'], ru: ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'] };
var DAYS_WHEN = {
  ua: ['у понеділок', 'у вівторок', 'у середу', 'у четвер', 'у п’ятницю', 'у суботу', 'у неділю'],
  ru: ['в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу', 'в воскресенье']
};

/** «Пн: вихідний, Вт–Нд: 07:00–17:00» */
function hoursText_(h, ru) {
  var D = DAYS_SHORT[ru ? 'ru' : 'ua'], parts = [], i = 0;
  while (i < 7) {
    var j = i;
    while (j + 1 < 7 && h[j + 1] === h[i]) j++;
    parts.push((i === j ? D[i] : D[i] + '–' + D[j]) + ': ' + (h[i] ? h[i].replace('-', '–') : (ru ? 'выходной' : 'вихідний')));
    i = j + 1;
  }
  return parts.join(', ');
}

/** «Відкрито зараз, до 17:00» / «Зачинено, відкриємось завтра о 07:00». Считается по киевскому времени. */
function pointStatus_(p, ru) {
  var now = kyivNow_();
  function mins(t) { return (+t.slice(0, 2)) * 60 + (+t.slice(3, 5)); }
  var h = p.h[now.dow];
  if (h) {
    if (now.min >= mins(h.slice(0, 5)) && now.min < mins(h.slice(6))) return (ru ? 'Открыто сейчас, до ' : 'Відкрито зараз, до ') + h.slice(6);
    if (now.min < mins(h.slice(0, 5))) return (ru ? 'Закрыто, откроемся сегодня в ' : 'Зачинено, відкриємось сьогодні о ') + h.slice(0, 5);
  }
  for (var i = 1; i <= 7; i++) {
    var d = (now.dow + i) % 7;
    if (!p.h[d]) continue;
    var when = i === 1 ? 'завтра' : DAYS_WHEN[ru ? 'ru' : 'ua'][d];
    return (ru ? 'Закрыто, откроемся ' : 'Зачинено, відкриємось ') + when + (ru ? ' в ' : ' о ') + p.h[d].slice(0, 5);
  }
  return '';
}

/** Ответ бота на кнопку «Наші точки на ринку». */
function pointsMessage_(st, ru, webapp, hasApp) {
  var L = ru ? 'ru' : 'ua';
  var points = readPoints_();
  var kb = [];
  var text = ru ? '📍 Наши точки на рынке' : '📍 Наші точки на ринку';
  if (!points.length) {
    text += '\n\n' + (ru ? st.address_ru + '\n' + st.hours_ru : st.address_ua + '\n' + st.hours_ua);
  }
  points.forEach(function (p) {
    var lines = ['', '', '🏪 ' + p[L]];
    if (p.a[L]) lines.push(p.a[L]);
    if (p.pl) lines.push(p.pl[L]);
    if (p.how) lines.push(p.how[L]);
    lines.push('🕒 ' + hoursText_(p.h, ru));
    var status = pointStatus_(p, ru);
    if (status) lines.push(status);
    if (p.tel) lines.push('📞 ' + p.tel);
    text += lines.join('\n');
    if (p.map) kb.push([{ text: (ru ? '🧭 Маршрут: ' : '🧭 Маршрут: ') + p[L].slice(0, 40), url: p.map }]);
  });
  if (hasApp) kb.push([{ text: ru ? '🛒 Открыть магазин' : '🛒 Відкрити магазин', web_app: { url: appUrl_(webapp, 'view=points') } }]);
  return { text: text.slice(0, 4000), kb: kb };
}

/** Строка клиенту после подтверждения заказа с самовывозом: куда и когда приходить. */
function pickupText_(o, ru, shop) {
  var p = o.point ? pointByName_(o.point) : null;
  if (!p) return ru ? '\nЖдём вас: ' + shop.address.ru + '\n' + shop.hours.ru : '\nЧекаємо на вас: ' + shop.address.ua + '\n' + shop.hours.ua;
  var L = ru ? 'ru' : 'ua';
  return (ru ? '\nЖдём вас: ' : '\nЧекаємо на вас: ') + p[L] + '\n' + p.a[L] + (p.pl ? ', ' + p.pl[L] : '') + '\n' + hoursText_(p.h, ru);
}

/* ------------------------------ Доставка: как пишется в таблицу ------------------------------ */

var NP_TYPE_UA = { branch: 'відділення', locker: 'поштомат', courier: 'кур’єр' };

/** Колонка «Доставка»: «самовивіз · Точка 1», «Нова пошта», «Нова пошта · поштомат», «Нова пошта · кур’єр». */
function deliveryCell_(o) {
  if (o.delivery === 'np') return 'Нова пошта' + (o.npType && o.npType !== 'branch' ? ' · ' + NP_TYPE_UA[o.npType] : '');
  return 'самовивіз' + (o.point ? ' · ' + o.point : '');
}

function parseDelivery_(text) {
  var s = String(text || ''), low = s.toLowerCase();
  if (low.indexOf('пошта') >= 0) {
    return { delivery: 'np', npType: low.indexOf('поштомат') >= 0 ? 'locker' : (low.indexOf('кур') >= 0 ? 'courier' : 'branch'), point: '' };
  }
  var m = s.match(/·\s*(.+)$/);
  return { delivery: 'pickup', npType: '', point: m ? m[1].trim() : '' };
}

function deliveryLine_(o) {
  if (o.delivery === 'np') {
    var type = o.npType || 'branch';
    if (type === 'courier') return 'Нова пошта, кур’єр: ' + o.city + ', ' + o.branch;
    return 'Нова пошта: ' + o.city + ', ' + (type === 'locker' ? 'поштомат ' : 'відділення ') + o.branch;
  }
  return o.point ? 'Самовивіз: ' + o.point : 'Самовивіз з ринку';
}

/** Номер ТТН для клиента: у пробной накладной (svc.tq) не отдаётся. */
function svcTtnClient_(svcText) {
  try { var s = JSON.parse(svcText || '{}') || {}; return s.tq ? '' : String(s.ttn || ''); } catch (err) { return ''; }
}
function svcTtn_(svcText) {
  try { return String((JSON.parse(svcText || '{}') || {}).ttn || ''); } catch (err) { return ''; }
}
/** Пробная накладная (svc.tq) с номером: только для админа, клиенту не отдаётся. */
function svcTrial_(svcText) {
  try { var s = JSON.parse(svcText || '{}') || {}; return !!(s.tq && s.ttn); } catch (err) { return false; }
}
/**
 * Колонка «ТТН» только пишется, а читается svc.ttn. Если накладную создал магазин (есть svc.tr), а админ стёр колонку «ТТН»,
 * считаем накладную стёртой: номер и метки (ttn/tr/tc/tn/tq/ar/nd) не видны ни в одном чтении и не мешают новому созданию.
 * Без колонки «ТТН» в таблице или с непустой ячейкой — текст без изменений.
 */
function svcLive_(svcText, ttnCell, hasCol) {
  if (!hasCol || String(ttnCell === null || ttnCell === undefined ? '' : ttnCell).trim() || !svcText || String(svcText).indexOf('"tr"') < 0) return svcText;
  try {
    var s = JSON.parse(svcText) || {};
    if (!s.tr) return svcText;
    ['ttn', 'tr', 'tc', 'tn', 'tq', 'ar', 'nd', 'td'].forEach(function (k) { delete s[k]; });
    return JSON.stringify(s);
  } catch (err) { return svcText; }
}

/* ------------------------------ Настройки витрины этапа 8 ------------------------------ */

/** Дополняет «shop» в каталоге: точки, страница «Від саду до столу», сезонная тема, контакт, подсказки НП. */
/** «SPC-001, spc-004; SPC-001» → ['SPC-001', 'SPC-004']: ID через запятую, пробел или с новой строки, без повторов. */
function idList_(text, max) {
  var out = [];
  String(text === null || text === undefined ? '' : text).toUpperCase().split(/[\s,;]+/).forEach(function (s) {
    s = s.replace(/[^A-ZА-ЯІЇЄҐ0-9_-]/g, '');
    if (s && out.indexOf(s) < 0 && out.length < (max || 50)) out.push(s);
  });
  return out;
}

/** home_rails_max: целое 1…8, по умолчанию 3. */
function railsMax_(v) {
  var n = Math.round(toNum_(v));
  return n >= 1 ? Math.min(8, n) : 3;
}

/** «26.12.2026» или «2026-12-26» → '2026-12-26'; не разобралось или такой даты нет — ''. */
function themeUntilParse_(raw) {
  var s = String(raw === null || raw === undefined ? '' : raw).replace(/^'/, '').trim(), y, m, d, x;
  if ((x = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) { d = +x[1]; m = +x[2]; y = +x[3]; }
  else if ((x = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { y = +x[1]; m = +x[2]; d = +x[3]; }
  else return '';
  var t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return '';
  return y + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
}

/** Тема, которая действует сейчас: после дня theme_until (по Киеву, включительно) — пусто. Дата не разобралась — тема как задана. */
function effectiveTheme_(st) {
  var theme = st.theme === 'newyear' || st.theme === 'navruz' ? st.theme : '';
  if (!theme) return '';
  var until = themeUntilParse_(st.theme_until);
  if (until && Utilities.formatDate(new Date(), 'Europe/Kiev', 'yyyy-MM-dd') > until) return '';
  if (until) { // тема выключится сама после этого дня: кэш каталога не должен жить дольше (с запасом в пользу ранней пересборки: 21:00 UTC)
    var up = until.split('-');
    catBound_(Date.UTC(+up[0], +up[1] - 1, +up[2], 21, 0, 0));
  }
  return theme;
}

function shopExtras8_(shop, st) {
  // Волна 2в: «Пригости друга». Пока выключено или подарок не задан — в каталоге ничего нет и ссылки не выдаются.
  var refGiftUa = String(st.referral_gift_ua || '').trim(), refGiftRu = String(st.referral_gift_ru || '').trim();
  if (String(st.referral_on).trim() === '1' && (refGiftUa || refGiftRu)) {
    shop.ref = { min: Math.max(0, Math.round(toNum_(st.referral_min_order))), gift: { ua: refGiftUa || refGiftRu, ru: refGiftRu || refGiftUa } };
  }
  // Волна 2б: подборка «Спеції від батька» — товары и тексты из настроек. Пусто — блока нет.
  var fatherIds = idList_(st.father_ids, 20);
  if (fatherIds.length) {
    shop.father = {
      ids: fatherIds,
      title: { ua: st.father_title_ua || st.father_title_ru, ru: st.father_title_ru || st.father_title_ua },
      text: { ua: st.father_text_ua || st.father_text_ru, ru: st.father_text_ru || st.father_text_ua }
    };
  }
  try {
    var points = readPoints_();
    if (points.length) shop.points = points;
  } catch (err) { console.warn('points: ' + err); }
  if (st.story_text_ua || st.story_text_ru) {
    shop.story = {
      title: { ua: st.story_title_ua || st.story_title_ru, ru: st.story_title_ru || st.story_title_ua },
      text: { ua: st.story_text_ua || st.story_text_ru, ru: st.story_text_ru || st.story_text_ua }
    };
    var photos = String(st.story_photos || '').split(/\s+/).map(normalizePhoto_).filter(function (u) { return /^https:\/\//.test(u); }).slice(0, 8);
    if (photos.length) shop.story.img = photos;
  }
  // Выпуск 9Б: число лент на главной, срок темы, новогоднее оформление, подпись к подарку.
  shop.railsMax = railsMax_(st.home_rails_max);
  var theme = effectiveTheme_(st);
  if (theme) shop.theme = theme;
  if (theme === 'newyear') {
    var ny = { snow: isYes_(st.ny_snow) ? 1 : 0 };
    var nyIds = idList_(st.ny_ids, 12);
    if (nyIds.length) ny.ids = nyIds; // buildCatalog_ оставит только ID, которые есть на витрине
    var nyUa = String(st.ny_order_until_ua || '').trim(), nyRu = String(st.ny_order_until_ru || '').trim();
    if (nyUa || nyRu) { ny.until = {}; if (nyUa) ny.until.ua = nyUa; if (nyRu) ny.until.ru = nyRu; }
    if (ny.snow || ny.ids || ny.until) shop.ny = ny;
  }
  if (isYes_(st.gift_note)) shop.giftNote = 1;
  var contact = contactUrl_(st);
  if (contact) shop.contact = contact;
  if (npKey_()) shop.np = 1;
  if (typeof npPriceOn_ === 'function' && npPriceOn_()) shop.npp = 1; // Stage9b2.gs: есть ключ и город отправителя — витрина может спрашивать np.price
  if (fopConfig_().on) shop.fop = 1; // только флаг: сами реквизиты на витрину не уходят
  var codNote = codNote_(shop);
  if (codNote) shop.codNote = codNote; // необязательно: текст о комиссии наложенного платежа; в объекте только непустые языки
}

/* Текст о комиссии наложенного платежа (настройки cod_note_ua / cod_note_ru; необязательные). Цифры подтверждены накладной и тарифом NovaPay. */
var COD_NOTE_KEYS = ['cod_note_ua', 'cod_note_ru'];
var COD_NOTE_UA1 = 'Нова пошта бере комісію за накладений платіж — зазвичай 20\u00a0₴ + 2\u00a0% від суми.';
var COD_NOTE_UA2 = 'Оплата на рахунок ФОП — без цієї комісії.';
var COD_NOTE_RU1 = 'Новая почта берёт комиссию за наложенный платёж — обычно 20\u00a0₴ + 2\u00a0% от суммы.';
var COD_NOTE_RU2 = 'Оплата на счёт ФОП — без этой комиссии.';

/**
 * { ua, ru } (только непустые языки) или null. Нет поля — наложенный платёж в магазине не включён или оба текста пусты.
 * Ключ есть в листе — берётся его значение (пусто — этого языка нет). Ключа нет — текст по умолчанию: первая фраза всегда,
 * вторая («оплата на ФОП без комиссии») только если ФОП включён и способ «card» доступен (shop.pay), иначе она была бы неправдой.
 */
function codNote_(shop) {
  if (!shop.pay || shop.pay.indexOf('cod') < 0) return null;
  readSettings_();
  var extra = settingsExtra_ || {};
  var fop = shop.pay.indexOf('card') >= 0 && fopConfig_().on;
  var out = {};
  var ua = 'cod_note_ua' in extra ? extra.cod_note_ua : COD_NOTE_UA1 + (fop ? ' ' + COD_NOTE_UA2 : '');
  var ru = 'cod_note_ru' in extra ? extra.cod_note_ru : COD_NOTE_RU1 + (fop ? ' ' + COD_NOTE_RU2 : '');
  if (ua) out.ua = ua;
  if (ru) out.ru = ru;
  return out.ua || out.ru ? out : null;
}

/* ------------------------------ 1.6 Хит недели и цены фасовок ------------------------------ */

var WEEK_HIT_MIN_ORDERS = 2;

/** «Хіт тижня»: товар в наличии, который за 7 дней был в наибольшем числе заказов (не меньше двух). Нет такого — null. */
function weekHit_(week, products) {
  var best = null, bestW = null;
  products.forEach(function (p) {
    var w = week && week[p.id];
    if (!p.a || !w || w[0] < WEEK_HIT_MIN_ORDERS) return;
    if (!bestW || w[0] > bestW[0] || (w[0] === bestW[0] && w[1] > bestW[1])) { best = p; bestW = w; }
  });
  return best;
}

/** «1 кг = 360; 500 г: 185» → { 1000: 360, 500: 185 } */
function parsePackPrices_(text) {
  var out = {};
  String(text || '').split(/[;\n]+/).forEach(function (part) {
    var m = part.replace(/ /g, ' ').match(/([\d.,]+)\s*(кг|kg|г|g)\s*[:=—–-]\s*([\d.,\s]+)/i);
    if (!m) return;
    var n = parseFloat(m[1].replace(',', '.'));
    var unit = m[2].toLowerCase();
    var g = Math.round(unit === 'кг' || unit === 'kg' ? n * 1000 : n);
    var price = Math.round(toNum_(m[3]));
    if (g > 0 && price > 0) out[g] = price;
  });
  return out;
}

/* ------------------------------ 1.5 Отзывы ------------------------------ */

var SHEET_REVIEWS = 'Відгуки';
var REVIEW_HEAD = ['ID', 'Дата', 'Замовлення', 'Telegram user id', 'Ім\'я', 'Товар ID', 'Товар', 'Оцінка', 'Текст', 'Фото', 'Статус', 'Мова', 'Модерував'];
var RV = { id: 0, date: 1, num: 2, uid: 3, name: 4, pid: 5, pname: 6, rate: 7, text: 8, photo: 9, status: 10, lang: 11, mod: 12 };
var RV_NEW = 'новий', RV_OK = 'схвалено', RV_HIDE = 'приховано';
var REVIEW_MIN_FOR_AVG = 3;
var REVIEW_TEXT_WINDOW_SEC = 7200; // сколько после оценки бот ждёт текст и фото отзыва

function ensureReviewsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_REVIEWS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_REVIEWS);
    sheet.getRange(1, 1, 1, REVIEW_HEAD.length).setValues([REVIEW_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('B:B').setNumberFormat('dd.MM.yyyy HH:mm');
  }
  return sheet;
}

function reviewRows_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_REVIEWS);
  if (!sheet || sheet.getLastRow() < 2) return { sheet: sheet, values: [] };
  return { sheet: sheet, values: sheet.getRange(2, 1, sheet.getLastRow() - 1, REVIEW_HEAD.length).getValues() };
}

/** { id товара: { s: сумма оценок, n: число отзывов } } — только одобренные. */
function reviewStats_() {
  var out = {};
  reviewRows_().values.forEach(function (row) {
    var rate = Math.round(toNum_(row[RV.rate]));
    var pid = String(row[RV.pid]).trim();
    if (String(row[RV.status]).trim() !== RV_OK || !pid || rate < 1 || rate > 5) return;
    var x = out[pid] || (out[pid] = { s: 0, n: 0 });
    x.s += rate; x.n++;
  });
  return out;
}

function reviewDate_(v) {
  return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()) ? Utilities.formatDate(v, 'Europe/Kiev', 'dd.MM.yyyy') : '';
}

/** Одобренные отзывы о товаре для витрины: имя (только имя), дата, оценка, текст, фото. */
function reviewsFor_(pid) {
  pid = clean_(pid, 40);
  if (!pid) return { ok: false, error: 'bad_form' };
  var cache = CacheService.getScriptCache();
  var key = 'rv_' + pid;
  var cached = cache.get(key);
  if (cached) return JSON.parse(cached);
  var list = [];
  var values = reviewRows_().values;
  for (var r = values.length - 1; r >= 0 && list.length < 30; r--) {
    var row = values[r];
    if (String(row[RV.pid]).trim() !== pid || String(row[RV.status]).trim() !== RV_OK) continue;
    var rate = Math.round(toNum_(row[RV.rate]));
    if (rate < 1 || rate > 5) continue;
    var item = { n: String(row[RV.name]).trim().split(/\s+/)[0].slice(0, 24), d: reviewDate_(row[RV.date]), r: rate };
    var text = String(row[RV.text]).trim();
    if (text) item.t = text;
    var photo = normalizePhoto_(String(row[RV.photo]).trim());
    if (/^https:\/\//.test(photo)) item.img = photo;
    list.push(item);
  }
  var out = { ok: true, reviews: list };
  cache.put(key, JSON.stringify(out), CACHE_TTL_SEC);
  return out;
}

function reviewCacheDrop_(pids) {
  var cache = CacheService.getScriptCache();
  pids.forEach(function (pid) { cache.remove('rv_' + pid); });
  if (typeof catalogDropSignals_ === 'function') catalogDropSignals_(); // Stage9b4.gs: оценки в каталоге считаются заново
  clearCatalogCache_(); // purge из doPost уходит только у admin.*; оценка покупателя и бот Worker не уведомляют
}

function nextReviewId_(values) {
  var max = 0;
  values.forEach(function (row) { var m = String(row[RV.id]).match(/^R-(\d+)$/); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  return max;
}

function reviewKeyboard_(num) {
  return [[1, 2, 3, 4, 5].map(function (n) { return { text: n + ' ⭐', callback_data: 'rv:' + num + ':' + n }; })];
}

/**
 * Раз в день: просим оценить заказы, которые стали «виконано» review_days дней назад.
 * Один раз на заказ. Тем, кто нажал «Більше не нагадувати», не пишем.
 */
function askReviews_() {
  var st = readSettings_();
  var days = Math.round(toNum_(st.review_days));
  if (!(days >= 1)) return 0;
  if (typeof fuDays_ === 'function' && fuDays_(st.followup1_days, 60) > 0) return 0; // followup1 («Як вам замовлення?», Stage9b2.gs) заменяет эту просьбу
  var token = scriptProps_().getProperty('BOT_TOKEN');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!token || !sheet || sheet.getLastRow() < 2) return 0;
  var col = orderCols_(sheet);
  if (col.uid < 0 || col.svc < 0) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  var stops = reminderStops_();
  var now = Date.now(), day = 24 * 3600 * 1000, sent = 0;
  values.forEach(function (row, r) {
    if (sent >= 30) return;
    var uid = cell_(row, col.uid);
    if (!uid || cell_(row, col.status) !== 'виконано' || cell_(row, col.source).indexOf('test') >= 0) return;
    var svc;
    try { svc = JSON.parse(cell_(row, col.svc) || '{}') || {}; } catch (err) { return; }
    if (!svc.dn || svc.rv) return;
    if (svc.f1) return; // по этому заказу уже ушло «Як вам замовлення?» (followup1): второе похожее сообщение не шлём
    var age = (now - svc.dn) / day;
    if (age < days) return;
    svc.rv = 1; // отмечаем в любом случае: второй просьбы не будет
    sheet.getRange(r + 2, col.svc + 1).setValue(JSON.stringify(svc));
    if (age >= days + 14 || stops[uid]) return;
    var ru = cell_(row, col.lang) === 'ru';
    var num = cell_(row, col.num);
    var kb = reviewKeyboard_(num);
    kb.push([{ text: ru ? 'Больше не напоминать' : 'Більше не нагадувати', callback_data: 'nr' }]);
    var res = tg_(token, 'sendMessage', {
      chat_id: uid,
      text: ru ? 'Как вам заказ ' + num + '? Оцените, пожалуйста, от 1 до 5 — это поможет другим покупателям.'
               : 'Як вам замовлення ' + num + '? Оцініть, будь ласка, від 1 до 5 — це допоможе іншим покупцям.',
      reply_markup: { inline_keyboard: kb }
    });
    if (res.ok) { sent++; if (typeof fuMarkSent_ === 'function') fuMarkSent_(uid); }
  });
  return sent;
}

/** Строки отзывов этого клиента по этому заказу: [{ at: номер строки листа, row }]. */
function reviewOf_(num, uid) {
  var data = reviewRows_();
  var out = [];
  data.values.forEach(function (row, r) {
    if (String(row[RV.num]).trim() === num && String(row[RV.uid]).trim() === String(uid)) out.push({ at: r + 2, row: row });
  });
  return { sheet: data.sheet, rows: out, all: data.values };
}

/** Клиент поставил оценку заказу: по строке на каждый товар заказа. Возвращает строки или null, если заказ не его. */
function reviewRate_(num, uid, rate, firstName) {
  var found = findOrder_(num);
  if (!found || found.o.uid !== String(uid) || found.o.status !== 'виконано' || String(found.o.source).indexOf('test') >= 0) return null;
  var ids = [];
  try { (JSON.parse(found.o.svc || '{}').i || []).forEach(function (it) { if (ids.indexOf(String(it[0])) < 0) ids.push(String(it[0])); }); } catch (err) { ids = []; }
  if (!ids.length) return null;
  var names = {};
  try { JSON.parse(getCatalogJson_()).products.forEach(function (p) { names[p.id] = p.ua; }); } catch (err) { names = {}; }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = ensureReviewsSheet_();
    var cur = reviewOf_(num, uid);
    if (cur.rows.length) { // оценку можно поменять, пока идёт разговор с ботом
      cur.rows.forEach(function (x) {
        sheet.getRange(x.at, RV.rate + 1).setValue(rate);
        sheet.getRange(x.at, RV.status + 1).setValue(RV_NEW);
      });
    } else {
      var next = nextReviewId_(cur.all);
      ids.slice(0, 20).forEach(function (pid) {
        var id = String(++next);
        while (id.length < 4) id = '0' + id;
        sheet.appendRow(['R-' + id, new Date(), num, '\'' + uid, safeCell_(clean_(firstName || found.o.name, 40)), pid,
          safeCell_(names[pid] || pid), rate, '', '', RV_NEW, found.o.lang, '']);
      });
    }
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  reviewCacheDrop_(ids);
  return reviewOf_(num, uid).rows;
}

function reviewListMarkup_(num, rows) {
  return { inline_keyboard: rows.slice(0, 20).map(function (x, i) {
    return [{ text: String(x.row[RV.pname]).slice(0, 40) + ' — ' + x.row[RV.rate] + ' ⭐', callback_data: 'ri:' + num + ':' + i }];
  }) };
}

/** Сообщение модераторам (право «Відгуки») с кнопками «Схвалити / Приховати». */
function notifyReview_(token, props, num, uid) {
  var rows = reviewOf_(num, uid).rows;
  if (!rows.length) return;
  var first = rows[0].row;
  var lines = ['📝 <b>Відгук на модерацію</b> · ' + escHtml_(num), '👤 ' + escHtml_(first[RV.name]), ''];
  rows.forEach(function (x) { lines.push('• ' + escHtml_(x.row[RV.pname]) + ' — ' + escHtml_(x.row[RV.rate]) + ' ⭐'); });
  var text = String(first[RV.text]).trim();
  if (text) lines.push('', '«' + escHtml_(text) + '»');
  var photo = String(first[RV.photo]).trim();
  var markup = { inline_keyboard: [[{ text: '✅ Схвалити', callback_data: 'rm:' + num + ':y' }, { text: '🚫 Приховати', callback_data: 'rm:' + num + ':n' }]] };
  adminList_(props).filter(function (a) { return a.active && a.perms.reviews; }).forEach(function (a) {
    var fileId = photo.indexOf('tg:') === 0 ? photo.slice(3).split(' ')[0] : '';
    var res = fileId
      ? tg_(token, 'sendPhoto', { chat_id: a.id, photo: fileId, caption: lines.join('\n').slice(0, 1000), parse_mode: 'HTML', reply_markup: markup })
      : { ok: false };
    if (!res.ok) tg_(token, 'sendMessage', { chat_id: a.id, text: lines.join('\n').slice(0, 4000), parse_mode: 'HTML', reply_markup: markup });
  });
}

/** Фото из Telegram → файл в папке фото на Google Drive. Не получилось — пустая строка (file_id остаётся в таблице). */
function saveTgPhoto_(token, fileId, name) {
  try {
    var info = tg_(token, 'getFile', { file_id: fileId });
    if (!info.ok || !info.result || !info.result.file_path) return '';
    var resp = UrlFetchApp.fetch('https://api.telegram.org/file/bot' + token + '/' + info.result.file_path, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) return '';
    var blob = resp.getBlob().setName(name + '.jpg');
    if (blob.getBytes().length > 5000000) return '';
    var file = photoFolder_().createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return 'https://drive.google.com/file/d/' + file.getId() + '/view';
  } catch (err) {
    console.warn('review photo: ' + safeErr_(err));
    return '';
  }
}

/** Текст и (или) фото отзыва от клиента, который только что поставил оценку. */
function reviewText_(msg, num, token, props) {
  var uid = String(msg.chat.id);
  var text = multiline_(msg.text || msg.caption || '', 600);
  var fileId = msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1].file_id : '';
  var photoCell = '';
  if (fileId) {
    var link = saveTgPhoto_(token, fileId, 'review-' + num + '-' + Date.now());
    photoCell = link || 'tg:' + fileId;
  }
  var pids = [];
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var cur = reviewOf_(num, uid);
    if (!cur.rows.length) return false;
    cur.rows.forEach(function (x) {
      if (text) cur.sheet.getRange(x.at, RV.text + 1).setValue(safeCell_(text));
      if (photoCell) cur.sheet.getRange(x.at, RV.photo + 1).setValue(photoCell);
      cur.sheet.getRange(x.at, RV.status + 1).setValue(RV_NEW);
      pids.push(String(x.row[RV.pid]));
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  reviewCacheDrop_(pids);
  var ru = String((msg.from && msg.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
  tg_(token, 'sendMessage', { chat_id: uid, text: ru ? 'Спасибо! Отзыв появится в магазине после проверки.' : 'Дякуємо! Відгук з’явиться в магазині після перевірки.' });
  notifyReview_(token, props, num, uid);
  return true;
}

/** Отзывы для админ-панели: последние 100, новые сверху. */
function listReviews_() {
  var values = reviewRows_().values;
  var list = [];
  for (var r = values.length - 1; r >= 0 && list.length < 100; r--) {
    var row = values[r];
    if (!String(row[RV.id]).trim()) continue;
    var photo = normalizePhoto_(String(row[RV.photo]).trim());
    list.push({ id: String(row[RV.id]).trim(), date: reviewDate_(row[RV.date]), num: String(row[RV.num]).trim(), name: String(row[RV.name]).trim(),
      pid: String(row[RV.pid]).trim(), pname: String(row[RV.pname]).trim(), rate: Math.round(toNum_(row[RV.rate])),
      text: String(row[RV.text]).trim(), img: /^https:\/\//.test(photo) ? photo : '', hasPhoto: !!String(row[RV.photo]).trim(),
      status: String(row[RV.status]).trim() || RV_NEW });
  }
  return { ok: true, reviews: list };
}

/**
 * Одобрить или скрыть отзыв. key — ID отзыва (R-0001) или номер заказа (P-0008: все отзывы этого заказа).
 * Текст и оценку админ изменить не может: меняется только статус.
 */
function moderateReview_(key, approve, token) {
  var status = approve ? RV_OK : RV_HIDE;
  var pids = [], changed = 0;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var data = reviewRows_();
    data.values.forEach(function (row, r) {
      var match = /^R-/.test(key) ? String(row[RV.id]).trim() === key : String(row[RV.num]).trim() === key;
      if (!match) return;
      var was = String(row[RV.status]).trim();
      pids.push(String(row[RV.pid]).trim());
      if (was === status) return;
      data.sheet.getRange(r + 2, RV.status + 1).setValue(status);
      data.sheet.getRange(r + 2, RV.mod + 1).setValue(safeCell_(actor_ ? actor_.name : ''));
      logAction_('Відгук', String(row[RV.id]).trim() + ' · ' + String(row[RV.pname]).trim(), was, status);
      changed++;
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  if (!pids.length) return { ok: false, error: 'not_found' };
  reviewCacheDrop_(pids);
  var out = listReviews_();
  out.changed = changed;
  out.status = status;
  return out;
}

/* ------------------------------ 1.6 Брошенная корзина ------------------------------ */

var SHEET_CARTS = 'Кошики';
var CART_HEAD = ['Telegram user id', 'Оновлено', 'Склад', 'Мова', 'Нагадано', 'Стоп'];
var CART_REMIND_EVERY_DAYS = 7;
var CART_REMIND_MAX_AGE_HOURS = 48;

function ensureCartsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_CARTS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_CARTS);
    sheet.getRange(1, 1, 1, CART_HEAD.length).setValues([CART_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('B:B').setNumberFormat('dd.MM.yyyy HH:mm');
    sheet.getRange('E:E').setNumberFormat('dd.MM.yyyy HH:mm');
  }
  return sheet;
}

function cartRow_(sheet, uid) {
  if (!sheet || sheet.getLastRow() < 2) return 0;
  var ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  for (var r = 0; r < ids.length; r++) if (String(ids[r][0]).trim() === String(uid)) return r + 2;
  return 0;
}

/** Витрина присылает состав корзины (без цен): [[id, граммы, количество], …]. Пустой список — корзину очистили. */
function handleCart_(body) {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) return { ok: false, error: 'not_configured' };
  var user = body.initData ? verifyInitData_(String(body.initData), token) : null;
  if (!user) return { ok: false, error: 'bad_auth' };
  var uid = String(user.id);
  if (!Array.isArray(body.items) || body.items.length > 50) return { ok: false, error: 'bad_form' };
  var items = [];
  body.items.forEach(function (it) {
    var id = String((it && it[0]) || ''), g = Math.max(0, Math.floor(Number(it && it[1]) || 0)), q = Math.floor(Number(it && it[2]) || 0);
    if (/^[A-Za-zА-Яа-яІЇЄҐіїєґ0-9_-]{1,40}$/.test(id) && g <= 100000 && q >= 1 && q <= 99) items.push([id, g, q]);
  });
  var cache = CacheService.getScriptCache();
  var rlKey = 'crt_' + uid;
  var count = parseInt(cache.get(rlKey), 10) || 0;
  if (count >= 40) return { ok: false, error: 'rate_limit' };
  cache.put(rlKey, String(count + 1), 3600);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = ensureCartsSheet_();
    var at = cartRow_(sheet, uid);
    var lang = body.lang === 'ru' ? 'ru' : 'ua';
    if (at) sheet.getRange(at, 2, 1, 3).setValues([[new Date(), items.length ? JSON.stringify(items) : '', lang]]);
    else if (items.length) sheet.appendRow(['\'' + uid, new Date(), JSON.stringify(items), lang, '', '']);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

/** Заказ оформлен — корзина больше не «брошенная». */
function clearCart_(uid) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CARTS);
  var at = cartRow_(sheet, uid);
  if (at) sheet.getRange(at, 3).setValue('');
}

/** На сколько дней «Не нагадувати» отключает напоминания: настройка cart_mute_days; пусто, 0 или мусор — 30; не больше 365. */
function cartMuteDays_() {
  var n = Math.round(toNum_(readSettings_().cart_mute_days));
  if (!(n >= 1)) n = 30;
  return Math.min(365, n);
}

/** Слово «день» в нужной форме: 1 день, 2–4 дні/дня, 5+ днів/дней (11–14 — как 5+). */
function daysWord_(n, ru) {
  var m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return ru ? 'день' : 'день';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return ru ? 'дня' : 'дні';
  return ru ? 'дней' : 'днів';
}

/** Подпись кнопки «Не нагадувати»: при 30 днях — «місяць», иначе «N днів». */
function cartMuteLabel_(n, ru) {
  if (n === 30) return ru ? 'Не напоминать месяц' : 'Не нагадувати місяць';
  return (ru ? 'Не напоминать ' : 'Не нагадувати ') + n + ' ' + daysWord_(n, ru);
}

var CART_LOG_HEADER = 'Події нагадувань'; // необязательная колонка листа «Кошики»: JSON {s:[мс отправленных напоминаний], m:[мс нажатий «не нагадувати»]}
var CART_LOG_KEEP_MS = 60 * 24 * 3600 * 1000;

/** Номер (с 1) колонки журнала напоминаний по названию заголовка; create — создать, если её нет. 0 — нет. */
function cartLogCol_(sheet, create) {
  var width = Math.max(sheet.getLastColumn(), CART_HEAD.length);
  var head = sheet.getRange(1, 1, 1, width).getValues()[0];
  for (var i = 0; i < head.length; i++) if (String(head[i]).trim().toLowerCase() === CART_LOG_HEADER.toLowerCase()) return i + 1;
  if (!create) return 0;
  var col = width + 1;
  sheet.getRange(1, col).setValue(CART_LOG_HEADER).setFontWeight('bold');
  return col;
}

/** Запоминает с датой, что напоминание отправлено (kind 's') или человек нажал «не нагадувати» (kind 'm'). Без блокировки: вызывающий решает. */
function cartLogAdd_(sheet, uid, kind) {
  try {
    var at = cartRow_(sheet, uid);
    if (!at) return;
    var col = cartLogCol_(sheet, true);
    var raw = sheet.getRange(at, col).getValues()[0][0], log = { s: [], m: [] };
    try { var p = JSON.parse(String(raw || '{}')); if (p && Array.isArray(p.s)) log.s = p.s; if (p && Array.isArray(p.m)) log.m = p.m; } catch (e) { /* пусто */ }
    var now = Date.now();
    log[kind] = log[kind].concat([now]).filter(function (t) { return now - Number(t) < CART_LOG_KEEP_MS; }).slice(-20);
    sheet.getRange(at, col).setValue(JSON.stringify(log));
  } catch (err) {
    console.warn('cart log: ' + safeErr_(err));
  }
}

/** За 30 дней с момента, когда начали вести журнал: сколько напоминаний о корзине ушло и сколько человек нажали «не напоминать». Нет данных — нули. */
function cartRemindStats_() {
  var out = { sent30: 0, muted30: 0 };
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CARTS);
    if (!sheet || sheet.getLastRow() < 2) return out;
    var col = cartLogCol_(sheet, false);
    if (!col) return out;
    var since = Date.now() - 30 * 24 * 3600 * 1000;
    sheet.getRange(2, col, sheet.getLastRow() - 1, 1).getValues().forEach(function (row) {
      var log;
      try { log = JSON.parse(String(row[0] || '{}')) || {}; } catch (e) { return; }
      var s = Array.isArray(log.s) ? log.s : [], m = Array.isArray(log.m) ? log.m : [];
      out.sent30 += s.filter(function (t) { return Number(t) >= since; }).length;
      if (m.some(function (t) { return Number(t) >= since; })) out.muted30++;
    });
  } catch (err) {
    console.warn('cart stats: ' + safeErr_(err));
  }
  return out;
}

/**
 * «Не нагадувати»: пауза на cart_mute_days дней от момента нажатия. В колонку «Стоп» пишется ДАТА окончания паузы (дата в ячейке);
 * старая отметка «так» (навсегда) отличается от неё и остаётся навсегда. Возвращает дату окончания (мс) или 0.
 */
function stopCartReminders_(uid) {
  if (!/^\d+$/.test(String(uid))) return 0;
  var until = new Date(Date.now() + cartMuteDays_() * 24 * 3600 * 1000);
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = ensureCartsSheet_();
    var at = cartRow_(sheet, uid);
    if (at) sheet.getRange(at, 6).setValue(until).setNumberFormat('dd.MM.yyyy');
    else sheet.appendRow(['\'' + uid, new Date(), '', '', '', until]);
    cartLogAdd_(sheet, uid, 'm');
  } finally {
    lock.releaseLock();
  }
  return until.getTime();
}

/** Выполняет запись в «Кошики» под блокировкой скрипта (tryLock 5 с). Не взяли — false, запись не сделана. */
function cartLocked_(fn) {
  var lock = LockService.getScriptLock();
  var got = false;
  try { got = lock.tryLock(5000); } catch (err) { got = false; }
  if (!got) return false;
  try { fn(); return true; } finally { lock.releaseLock(); }
}

/**
 * Раз в час: если корзина лежит cart_remind_hours часов и заказа нет — одно сообщение «Ваш кошик чекає».
 * Одна корзина — одно напоминание, одному человеку — не чаще раза в 7 дней, после «Не нагадувати» — пауза cart_mute_days дней (старая отметка «так» — навсегда).
 */
function remindCarts_() {
  var st = readSettings_();
  var hours = Math.round(toNum_(st.cart_remind_hours));
  if (!(hours >= 1)) return 0;
  var props = scriptProps_();
  var token = props.getProperty('BOT_TOKEN');
  var webapp = props.getProperty('WEBAPP_URL');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CARTS);
  if (!token || !/^https:\/\//.test(webapp || '') || !sheet || sheet.getLastRow() < 2) return 0;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, CART_HEAD.length).getValues();
  var byId = null;
  var muteDays = cartMuteDays_();
  var now = Date.now(), hour = 3600 * 1000, sent = 0;
  function time(v) { return Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime()) ? v.getTime() : 0; }
  values.forEach(function (row, r) {
    if (sent >= 30) return;
    var uid = String(row[0]).trim();
    var updated = time(row[1]), reminded = time(row[4]);
    // «Стоп»: «так» — навсегда (старая отметка); дата — пауза до этой даты, потом напоминания идут как обычно
    if (!/^\d+$/.test(uid) || !String(row[2]).trim() || isYes_(row[5]) || time(row[5]) > now || !updated) return;
    var age = (now - updated) / hour;
    if (age < hours || age >= CART_REMIND_MAX_AGE_HOURS) return;
    if (reminded && (reminded >= updated || now - reminded < CART_REMIND_EVERY_DAYS * 24 * hour)) return;
    var items;
    try { items = JSON.parse(String(row[2])); } catch (err) { return; }
    if (!byId) {
      byId = {};
      JSON.parse(getCatalogJson_()).products.forEach(function (p) { byId[p.id] = p; });
    }
    var ru = String(row[3]).trim() === 'ru';
    var names = [];
    (items || []).forEach(function (it) {
      var p = byId[String(it[0])];
      if (p && p.a && names.length < 6) names.push('• ' + ((ru && p.ru) || p.ua) + (it[1] ? ' ' + weightLabel_(it[1]) : '') + ' × ' + it[2]);
    });
    if (!names.length) return; // всё, что было в корзине, закончилось — не зовём
    // отмечаем до отправки: второй попытки не будет. Запись — под блокировкой и только на время записи (не на время запроса к Telegram).
    // Не взяли блокировку — человека пропускаем: напомним в следующий час.
    if (!cartLocked_(function () { var at = cartRow_(sheet, uid); if (at) sheet.getRange(at, 5).setValue(new Date()); })) return;
    var res = tg_(token, 'sendMessage', {
      chat_id: uid,
      text: (ru ? 'Ваша корзина ждёт:\n' : 'Ваш кошик чекає:\n') + names.join('\n'),
      reply_markup: { inline_keyboard: [
        [{ text: ru ? '🛒 Оформить' : '🛒 Оформити', web_app: { url: appUrl_(webapp, 'view=cart') } }],
        [{ text: cartMuteLabel_(muteDays, ru), callback_data: 'nc' }]
      ] }
    });
    if (res.ok) { sent++; cartLocked_(function () { cartLogAdd_(sheet, uid, 's'); }); if (typeof fuMarkSent_ === 'function') fuMarkSent_(uid); }
  });
  return sent;
}

/* ------------------------------ 1.7 ТТН ------------------------------ */

var TTN_TRACK_URL = 'https://novaposhta.ua/tracking/?cargo_number=';

/** Бот спрашивает номер накладной у админа, который нажал «Відправлено». */
function askTtn_(token, chatId, adminId, num) {
  CacheService.getScriptCache().put('ttn_' + adminId, num, 21600);
  tg_(token, 'sendMessage', {
    chat_id: chatId,
    text: '📮 ТТН для замовлення ' + num + ': надішліть номер накладної відповіддю на це повідомлення (або просто наступним повідомленням).',
    reply_markup: { inline_keyboard: [[{ text: 'Пропустити', callback_data: 'tx:' + num }]] }
  });
}

/** Записывает ТТН в заказ, обновляет сообщения админов и пишет клиенту номер с кнопкой «Відстежити». */
function setTtn_(num, ttn, token, quiet, meta) { // quiet: true — клиенту номер не шлём (пробная накладная); meta {tr, tc, tq} — Ref документа, время, признак пробной: пишутся в том же проходе, что и номер
  ttn = String(ttn || '').replace(/[\s-]+/g, '');
  if (!/^\d{10,20}$/.test(ttn)) return { ok: false, error: 'bad_ttn' };
  var found, was;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    found = findOrder_(num);
    if (!found) return { ok: false, error: 'not_found' };
    if (found.col.svc < 0) return { ok: false, error: 'server_error' };
    var svc;
    try { svc = JSON.parse(found.o.svc || '{}') || {}; } catch (err) { svc = {}; }
    was = String(svc.ttn || '');
    if (was !== ttn || (svc.tn && String(svc.tn) !== ttn)) { // другой номер (опечатка, ручной ввод): метки прежней накладной и отслеживания сбрасываются
      ['tr', 'tc', 'tn', 'tq', 'ar', 'nd', 'td'].forEach(function (k) { delete svc[k]; });
    }
    svc.ttn = ttn;
    if (meta && meta.tr) { svc.tr = meta.tr; svc.tc = meta.tc; svc.tn = ttn; if (meta.tq) svc.tq = 1; } // одним проходом с номером: удаление не успеет между ними
    found.o.svc = JSON.stringify(svc);
    found.sheet.getRange(found.rowIndex, found.col.svc + 1).setValue(found.o.svc);
    if (found.col.ttn >= 0) found.sheet.getRange(found.rowIndex, found.col.ttn + 1).setValue('\'' + ttn);
    SpreadsheetApp.flush();
    if (was !== ttn) logAction_('Замовлення: ТТН', num, was, ttn);
  } finally {
    lock.releaseLock();
  }
  var o = found.o;
  var targets = [];
  try { targets = (JSON.parse(o.svc || '{}').m) || []; } catch (err) { targets = []; }
  targets.forEach(function (t) {
    tg_(token, 'editMessageText', { chat_id: t[0], message_id: t[1], text: adminText_(o, ''), parse_mode: 'HTML',
      disable_web_page_preview: true, reply_markup: adminKeyboard_(o.num) });
  });
  var told = null;
  if (was !== ttn && !quiet && o.uid && String(o.source).indexOf('test') < 0) {
    var ru = o.lang === 'ru';
    told = !!tg_(token, 'sendMessage', {
      chat_id: o.uid,
      text: ru ? '📮 Заказ ' + num + ' едет Новой почтой. Номер накладной (ТТН): ' + ttn
               : '📮 Замовлення ' + num + ' їде Новою поштою. Номер накладної (ТТН): ' + ttn,
      reply_markup: { inline_keyboard: [[{ text: ru ? 'Отследить' : 'Відстежити', url: TTN_TRACK_URL + ttn }]] }
    }).ok;
  }
  return { ok: true, ttn: ttn, told: told };
}

/* ------------------------------ Бот: новые сообщения и кнопки этапа 8 ------------------------------ */

/** true — сообщение обработано здесь (номер ТТН от админа или текст/фото отзыва от клиента). */
function handleMessage8_(msg, token, props) {
  if (!msg.chat || msg.chat.type !== 'private') return false;
  var uid = String(msg.chat.id);
  var cache = CacheService.getScriptCache();
  var text = typeof msg.text === 'string' ? msg.text.trim() : '';
  // 1) Админ прислал номер ТТН: ответом на вопрос бота или следующим сообщением после «Відправлено».
  if (/^[\d\s-]{10,26}$/.test(text)) {
    var me = adminAccess_(uid, props);
    if (me && me.perms.st) {
      var reply = msg.reply_to_message && String(msg.reply_to_message.text || '').match(/ТТН для замовлення (P-\d+)/);
      var num = reply ? reply[1] : cache.get('ttn_' + uid);
      if (num) {
        actor_ = { id: uid, name: clean_((msg.from && msg.from.first_name) || me.name || '', 60) };
        var res = setTtn_(num, text, token);
        cache.remove('ttn_' + uid);
        tg_(token, 'sendMessage', { chat_id: uid, text: res.ok
          ? 'ТТН ' + res.ttn + ' записано в замовлення ' + num + '.' + (res.told ? ' Клієнт отримав номер і кнопку «Відстежити».' : (res.told === false ? ' Клієнту написати не вдалося.' : ''))
          : (res.error === 'bad_ttn' ? 'Це не схоже на номер ТТН (потрібно 10–20 цифр). Надішліть ще раз.' : 'Замовлення ' + num + ' не знайдено.') });
        return true;
      }
    }
  }
  // 1б) Ответ клиента на «Як вам замовлення?» (followup1): пересылается админам с правом «Замовлення: статуси».
  if (text && text.charAt(0) !== '/' && typeof fuReply_ === 'function' && !(msg.photo && msg.photo.length) && !cache.get('rvt_' + uid)) {
    if (fuReply_(msg, uid, text, token, props)) return true;
  }
  // 2) Клиент после оценки прислал текст и (или) фото отзыва.
  var pending = cache.get('rvt_' + uid);
  if (pending && (msg.photo && msg.photo.length || (text && text.charAt(0) !== '/'))) {
    if (reviewText_(msg, pending, token, props)) {
      cache.put('rvt_' + uid, pending, 900); // ещё немного ждём: текст и фото могут прийти двумя сообщениями
      return true;
    }
  }
  return false;
}

/** true — нажатие обработано здесь: отзывы (rv, rp, ri, rq, rm), корзина (nc), ТТН (tx). */
function handleCallback8_(cq, token, props, answer) {
  var data = String(cq.data || '');
  var fromId = String(cq.from && cq.from.id);
  var chatId = cq.message && cq.message.chat ? String(cq.message.chat.id) : fromId;
  var mid = cq.message ? cq.message.message_id : 0;
  var ru = String((cq.from && cq.from.language_code) || '').toLowerCase().indexOf('ru') === 0;
  var m;
  function noButtons() { if (mid) tg_(token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: [] } }); }

  if (data === 'nc') { // клиент отказался от напоминаний о корзине
    var until = stopCartReminders_(fromId);
    var untilText = until ? Utilities.formatDate(new Date(until), 'Europe/Kiev', 'dd.MM.yyyy') : '';
    answer(ru ? 'Хорошо' : 'Добре'); // всплывающий ответ короткий; строка с датой — обычным сообщением в чат (не чаще раза в минуту)
    var ncCache = CacheService.getScriptCache();
    if (untilText && !ncCache.get('ncm_' + fromId)) {
      ncCache.put('ncm_' + fromId, '1', 60);
      tg_(token, 'sendMessage', { chat_id: chatId, text: (ru ? 'Хорошо, не будем напоминать до ' : 'Добре, не нагадуватимемо до ') + untilText });
    }
    noButtons();
    return true;
  }
  if ((m = data.match(/^rv:(P-\d+):([1-5])$/))) { // оценка заказа
    var rows = reviewRate_(m[1], fromId, +m[2], cq.from && cq.from.first_name);
    if (!rows) { answer(ru ? 'Заказ не найден' : 'Замовлення не знайдено'); return true; }
    answer(ru ? 'Спасибо!' : 'Дякуємо!');
    noButtons();
    CacheService.getScriptCache().put('rvt_' + fromId, m[1], REVIEW_TEXT_WINDOW_SEC);
    var kb = rows.length > 1 ? [[{ text: ru ? 'Оценить товары по отдельности' : 'Оцінити товари окремо', callback_data: 'rp:' + m[1] }]] : [];
    var payload = { chat_id: chatId, text: ru
      ? 'Спасибо за оценку: ' + m[2] + ' из 5.\nЕсли хотите, напишите пару слов о заказе ответным сообщением — можно с фото. Это необязательно.'
      : 'Дякуємо за оцінку: ' + m[2] + ' з 5.\nЯкщо хочете, напишіть кілька слів про замовлення повідомленням у відповідь — можна з фото. Це необов’язково.' };
    if (kb.length) payload.reply_markup = { inline_keyboard: kb };
    tg_(token, 'sendMessage', payload);
    notifyReview_(token, props, m[1], fromId);
    return true;
  }
  if ((m = data.match(/^rp:(P-\d+)$/))) { // список товаров заказа: оценить каждый отдельно
    var list = reviewOf_(m[1], fromId).rows;
    answer('');
    if (list.length) tg_(token, 'sendMessage', { chat_id: chatId, text: ru ? 'Нажмите на товар, чтобы изменить его оценку:' : 'Натисніть на товар, щоб змінити його оцінку:',
      reply_markup: reviewListMarkup_(m[1], list) });
    return true;
  }
  if ((m = data.match(/^ri:(P-\d+):(\d{1,2})$/))) { // выбран товар — показываем 1–5
    var one = reviewOf_(m[1], fromId).rows[+m[2]];
    answer('');
    if (one && mid) tg_(token, 'editMessageText', { chat_id: chatId, message_id: mid, text: String(one.row[RV.pname]),
      reply_markup: { inline_keyboard: [[1, 2, 3, 4, 5].map(function (n) { return { text: n + ' ⭐', callback_data: 'rq:' + m[1] + ':' + m[2] + ':' + n }; })] } });
    return true;
  }
  if ((m = data.match(/^rq:(P-\d+):(\d{1,2}):([1-5])$/))) { // оценка отдельного товара
    var cur = reviewOf_(m[1], fromId);
    var x = cur.rows[+m[2]];
    if (!x) { answer(''); return true; }
    cur.sheet.getRange(x.at, RV.rate + 1).setValue(+m[3]);
    cur.sheet.getRange(x.at, RV.status + 1).setValue(RV_NEW);
    SpreadsheetApp.flush();
    reviewCacheDrop_([String(x.row[RV.pid])]);
    answer(ru ? 'Оценка сохранена' : 'Оцінку збережено');
    var again = reviewOf_(m[1], fromId).rows;
    if (mid) tg_(token, 'editMessageText', { chat_id: chatId, message_id: mid, text: ru ? 'Нажмите на товар, чтобы изменить его оценку:' : 'Натисніть на товар, щоб змінити його оцінку:',
      reply_markup: reviewListMarkup_(m[1], again) });
    return true;
  }
  if ((m = data.match(/^rm:(P-\d+):([yn])$/))) { // модерация: только админ с правом «Відгуки»
    var mod = adminAccess_(fromId, props) || adminAccess_(chatId, props);
    if (!mod || !mod.perms.reviews) { answer('У вас немає права «Відгуки»'); return true; }
    actor_ = { id: fromId, name: clean_((cq.from && cq.from.first_name) || mod.name || '', 60) };
    var res = moderateReview_(m[1], m[2] === 'y', token);
    answer(res.ok ? 'Відгук: ' + res.status : 'Відгук не знайдено');
    return true;
  }
  if ((m = data.match(/^tx:(P-\d+)$/))) { // «Пропустити» в вопросе про ТТН
    var adm = adminAccess_(fromId, props) || adminAccess_(chatId, props);
    if (!adm) { answer('Немає доступу'); return true; }
    CacheService.getScriptCache().remove('ttn_' + fromId);
    answer('Без ТТН');
    if (mid) tg_(token, 'editMessageText', { chat_id: chatId, message_id: mid, text: '📮 ТТН для замовлення ' + m[1] + ': пропущено. Номер можна додати пізніше в адмін-панелі.' });
    return true;
  }
  return false;
}

/* ------------------------------ 1.7 Нова пошта: заготовка под API ------------------------------ */
/*
 * Без Script Property NP_API_KEY модуль выключен: город и отделение клиент вводит руками.
 * С ключом витрина получает подсказки: ?action=np.city&q=хар → города, ?action=np.wh&city=<ref>&q=12 → отделения.
 * Ответы Новой почты кэшируются на 24 часа в два слоя (CacheService 6 ч + скрытый лист «Кеш НП»), см. Stage9b3.gs; при «To many requests» — пауза 10 минут.
 */

var NP_API_URL = 'https://api.novaposhta.ua/v2.0/json/';
var NP_MAX_CALLS_PER_HOUR = 600;        // админские вызовы (накладные, трекинг): свой счётчик, публичные подсказки его не расходуют
var NP_MAX_PUBLIC_CALLS_PER_HOUR = 400; // публичные np.city / np.wh / np.price: потолок ниже, суточная квота UrlFetch общая с Telegram

function npKey_() {
  return String(scriptProps_().getProperty('NP_API_KEY') || '').trim();
}

/** Запрос к API Новой почты с кэшем. null — модуль выключен или запрос не удался. */
function npCall_(method, properties, opts) {
  var key = npKey_();
  if (!key) return null;
  var cache = CacheService.getScriptCache();
  // opts (Stage9b2): model — 'Address' по умолчанию, 'InternetDocument', 'TrackingDocument'; errOut — объект, куда пишется короткая причина
  // без ключа (text, api: true — отказ самого API); quiet — не слать админам «Підказки НП не працюють» (ошибки накладных — не про подсказки).
  var model = opts && opts.model ? String(opts.model) : 'Address';
  var eo = opts && opts.errOut ? opts.errOut : null;
  var quiet = !!(opts && opts.quiet);
  var admin = !!(opts && opts.admin); // админское действие (накладная, трекинг, сверка отделения): отдельный счётчик
  function fail(why, api, nocall) {
    if (eo) { eo.text = npSafeReason_(why, key, 300); eo.api = !!api; eo.nocall = !!nocall; } // nocall — запрос в API не уходил (лимит)
    if (quiet) console.warn('np: ' + npSafeReason_(why, key)); else npReport_(why, key);
    return null;
  }
  var cacheKey = ('np_' + (model === 'Address' ? '' : model + '_') + method + '_' + JSON.stringify(properties)).slice(0, 240);
  var noCache = !!(opts && opts.noCache);
  var cached = noCache ? null : cache.get(cacheKey);
  if (cached) return JSON.parse(cached);
  // Выпуск 9Б3: пауза после «To many requests» (Stage9b3.gs). Ответы из кэша выше отдаются и во время паузы; сети нет вообще, ни публичной, ни админской.
  var pausedFor = typeof npPauseLeftSec_ === 'function' ? npPauseLeftSec_() : 0;
  if (pausedFor > 0) {
    if (eo) { eo.text = 'paused'; eo.api = false; eo.nocall = true; eo.paused = true; eo.retryAfter = pausedFor; }
    return null;
  }
  function limited() { // НП ответила лимитом: пауза 10 минут, один раз в сутки тревога админам; npReport_ («Підказки НП не працюють») не шлём
    if (typeof npPauseSet_ === 'function') npPauseSet_();
    console.warn('np: ліміт запитів, пауза 10 хв');
    if (typeof npLimitAlert_ === 'function') npLimitAlert_();
    if (eo) { eo.text = 'paused'; eo.api = false; eo.nocall = false; eo.paused = true; eo.retryAfter = typeof npPauseLeftSec_ === 'function' ? npPauseLeftSec_() : 600; }
    return null;
  }
  // Счётчик за час: «число|начало окна». Окно не продлевается каждым запросом.
  var ckCalls = admin ? 'np_calls_adm' : 'np_calls', maxCalls = admin ? NP_MAX_CALLS_PER_HOUR : NP_MAX_PUBLIC_CALLS_PER_HOUR;
  var now = Date.now(), parts = String(cache.get(ckCalls) || '').split('|');
  var calls = parseInt(parts[0], 10) || 0, t0 = parseInt(parts[1], 10) || now;
  if (now - t0 > 3600000) { calls = 0; t0 = now; }
  if (calls >= maxCalls) {
    if (eo) eo.ownLimit = Math.max(1, Math.ceil((t0 + 3600000 - now) / 1000)); // свой счётчик сервера: витрине отвечаем 'busy' (npBusy_, Stage9b3.gs)
    return fail('перевищено ліміт запитів на годину (' + maxCalls + ')', false, true);
  }
  cache.put(ckCalls, (calls + 1) + '|' + t0, 3600);
  try {
    var res = UrlFetchApp.fetch(NP_API_URL, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ apiKey: key, modelName: model, calledMethod: method, methodProperties: properties }) });
    var code = typeof res.getResponseCode === 'function' ? res.getResponseCode() : 200;
    var data;
    try { data = JSON.parse(res.getContentText()); } catch (e1) { data = null; }
    if (typeof npLimitHit_ === 'function' && npLimitHit_(code, data)) return limited();
    if (!data) return fail(code !== 200 ? 'відповідь API ' + code : 'некоректна відповідь API', false);
    if (!data.success || !Array.isArray(data.data)) {
      var why = [].concat(data.errors || [], data.errorCodes || []).join('; ');
      return fail('API відхилило запит' + (why ? ': ' + why : ''), true);
    }
    var text = JSON.stringify(data.data);
    if (!noCache && text.length < 90000) cache.put(cacheKey, text, 21600);
    return data.data;
  } catch (err) {
    return fail('помилка зв’язку: ' + safeErr_(err), false);
  }
}

/** Причина без ключа и без адресов (URL может содержать ключ): коротко, для админа и для лога. */
function npSafeReason_(text, key, max) {
  var s = String(text === null || text === undefined ? '' : text);
  if (key) s = s.split(key).join('***');
  var phones = [];
  ['NP_SENDER_REF', 'NP_SENDER_CONTACT', 'NP_SENDER_CITY', 'NP_SENDER_ADDRESS', 'NP_SENDER_PHONE'].forEach(function (k) {
    var v = '';
    try { v = String(scriptProps_().getProperty(k) || '').trim(); } catch (err) { v = ''; }
    if (v.length >= 4) s = s.split(v).join('***');
    var d = v.replace(/\D/g, '');
    if (d.length >= 7) s = s.split(d).join('***'); // телефон в виде одних цифр
    if (v.length >= 4) s = s.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '***'); // Ref-ы и прочее без учёта регистра
    if (d.length >= 9 && k === 'NP_SENDER_PHONE') phones.push(d.slice(-9));
  });
  if (phones.length) { // телефон отправителя в любой записи: пробелы, дефисы, скобки, +38, 0XX…
    s = s.replace(/\+?\d[\d\s().\-]{7,}\d/g, function (m) { // 9 цифр телефона — подстрока цифр отрезка (не только хвост: «0501234567 доб. 12»); маскируется весь отрезок
      var dg = m.replace(/\D/g, '');
      return dg.length >= 9 && phones.some(function (p) { return dg.indexOf(p) >= 0; }) ? '***' : m;
    });
  }
  if (typeof npSecretValues_ === 'function') { try { npSecretValues_().forEach(function (v) { if (v && v.length >= 7) s = s.replace(new RegExp(String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '***'); }); } catch (err2) { /* только прежняя очистка */ } }
  return s.replace(/https?:\/\/\S+/gi, '[url]').replace(/\s+/g, ' ').trim().slice(0, max || 120);
}

/** Сбой API Новой почты: в лог (без ключа) и админам не чаще раза в 24 часа. Витрина о причине не узнаёт. */
function npReport_(reason, key) {
  var safe = npSafeReason_(reason, key);
  try {
    console.warn('np: ' + safe);
    var props = scriptProps_();
    var day = 24 * 3600 * 1000, now = Date.now();
    if (now - (Number(props.getProperty('NP_ALERT_AT')) || 0) < day) return;
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) return;
    try {
      if (now - (Number(props.fresh('NP_ALERT_AT')) || 0) < day) return; // кто-то успел раньше
      props.setProperty('NP_ALERT_AT', String(now));
    } finally {
      lock.releaseLock();
    }
    var token = props.getProperty('BOT_TOKEN');
    if (!token) return;
    orderNotifyIds_(props).forEach(function (chatId) {
      tg_(token, 'sendMessage', { chat_id: chatId, text: 'Підказки Нової пошти не працюють: ' + safe + '. Клієнти вводять місто й відділення вручну, замовлення приймаються.' });
    });
  } catch (err) {
    console.warn('np report failed');
  }
}

var NP_CITY_RU_UA = [
  ['харьков', 'Харків'], ['киев', 'Київ'], ['одесса', 'Одеса'], ['днепр', 'Дніпро'], ['львов', 'Львів'], ['запорожье', 'Запоріжжя'],
  ['николаев', 'Миколаїв'], ['винница', 'Вінниця'], ['полтава', 'Полтава'], ['чернигов', 'Чернігів'], ['черкассы', 'Черкаси'],
  ['житомир', 'Житомир'], ['сумы', 'Суми'], ['ровно', 'Рівне'], ['тернополь', 'Тернопіль'], ['луцк', 'Луцьк'], ['ужгород', 'Ужгород'],
  ['ивано-франковск', 'Івано-Франківськ'], ['хмельницкий', 'Хмельницький'], ['кривой рог', 'Кривий Ріг'], ['кропивницкий', 'Кропивницький'],
  ['херсон', 'Херсон'], ['черновцы', 'Чернівці']
];

/** Русское написание крупного города (целиком или началом при наборе) → украинское. Если набранное уже годится как начало украинского названия — не трогаем. */
function npCityUa_(q) {
  var low = String(q).toLowerCase().replace(/\s+/g, ' ').trim();
  for (var i = 0; i < NP_CITY_RU_UA.length; i++) {
    var ru = NP_CITY_RU_UA[i][0], ua = NP_CITY_RU_UA[i][1];
    if (low.length >= 2 && ru.indexOf(low) === 0 && ua.toLowerCase().indexOf(low) !== 0) return ua;
  }
  return q;
}

/** Строка запроса для ключа кэша: без регистра и лишних пробелов (і/и и прочие буквы не трогаем). */
function npNormQ_(q) { return String(q).toLowerCase().replace(/\s+/g, ' ').trim(); }

/**
 * Подсказки городов. Кэш по нормализованной строке: 24 часа (быстрый слой + лист «Кеш НП»), «ничего не найдено» — 1 час, ошибка не кэшируется.
 * Одинаковый запрос одновременно — один вызов НП. Пауза из-за лимита: ответ {ok:false, retryAfter:сек}, сети нет.
 */
function npCities_(q) {
  if (!npKey_()) return { ok: false, error: 'off' };
  q = clean_(q, 200);
  if (q.length < 2 || q.length > 40) return { ok: true, list: [] };
  var name = npCityUa_(q), ck = 'npc2_' + npNormQ_(name);
  function fromCache() {
    var t = npCacheGet_(ck, true);
    if (t === null) return null;
    try { var l = JSON.parse(t); return Array.isArray(l) ? l : null; } catch (e) { return null; }
  }
  var hit = fromCache();
  if (hit) return { ok: true, list: hit };
  var lead = npLead_(ck, 6, function () { return npCacheGet_(ck, true); });
  if (lead.value !== undefined) { hit = fromCache(); if (hit) return { ok: true, list: hit }; }
  if (!lead.lead) return { ok: false, error: 'busy' }; // такой же запрос уже в пути: дубль не шлём
  try {
    var eo = {};
    var data = npCall_('searchSettlements', { CityName: name, Limit: '30' }, { noCache: true, errOut: eo });
    if (!data) return npFailOut_({ ok: false }, eo);
    var towns = [], rest = [];
    ((data[0] && data[0].Addresses) || []).forEach(function (a) {
      if (!a || !a.DeliveryCity || !a.Present || !(Number(a.Warehouses) > 0)) return; // только пункты, куда есть кому доставить
      var item = { n: String(a.Present).slice(0, 120), s: String(a.MainDescription || a.Present).slice(0, 60), ref: String(a.DeliveryCity) };
      (/^м\./.test(item.n) || String(a.SettlementTypeCode || '') === 'м.' ? towns : rest).push(item);
    });
    var list = towns.concat(rest).slice(0, 10);
    npCachePut_(ck, JSON.stringify(list), list.length ? NP_TTL_LONG : NP_TTL_EMPTY, npNormQ_(name).length < NP_HINT_LONG_MIN); // короткие начала слов — только быстрый слой
    return { ok: true, list: list };
  } finally {
    lead.done();
  }
}

var NP_WH_PAGE = 500, NP_WH_MAX_PAGES = 12, NP_WH_MAX_MS = 20000;

/**
 * Все отделения и почтоматы города: [[номер, 'адрес', 'w'|'p'], …] по возрастанию номера. Общий список города (npWhLoad_, Stage9b3.gs):
 * кэш 24 часа в двух слоях, один набор страниц на всех покупателей, остановка на первой ошибке и на паузе из-за лимита.
 */
function npWarehousesAll_(cityRef) {
  if (!npKey_()) return { ok: false, error: 'off' };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cityRef)) return { ok: false };
  var eo = {};
  var rich = npWhLoad_(cityRef, false, eo);
  if (!rich) return npFailOut_({ ok: false }, eo);
  return { ok: true, list: rich.l.map(function (x) { return [x[0], x[1], x[2]]; }) };
}

/**
 * Старый путь подсказок отделения (на каждый ввод). Если список города уже в кэше — отвечает из него без сети; иначе один запрос
 * по (город, строка), кэш 24 часа, «пусто» — 1 час, ошибка не кэшируется.
 */
function npWarehouses_(cityRef, q, type) {
  if (!npKey_()) return { ok: false, error: 'off' };
  if (!/^[0-9a-f-]{36}$/i.test(cityRef)) return { ok: false, error: 'bad_form' };
  q = clean_(q, 40);
  var rich = npWhPeek_(cityRef);
  if (rich) return { ok: true, list: npWhLocalSearch_(rich, q, type) };
  var ck = 'npwq_' + cityRef.toLowerCase() + '_' + npNormQ_(q);
  function fromCache() {
    var t = npCacheGet_(ck, true);
    if (t === null) return null;
    try { var l = JSON.parse(t); return Array.isArray(l) ? l : null; } catch (e) { return null; }
  }
  function view(raw) {
    var list = [];
    raw.forEach(function (w) {
      if ((type === 'locker') !== (w[2] === 1)) return;
      if (list.length < 12) list.push({ n: String(w[0]), num: String(w[1] || '') });
    });
    return { ok: true, list: list };
  }
  var hit = fromCache();
  if (hit) return view(hit);
  var lead = npLead_(ck, 6, function () { return npCacheGet_(ck, true); });
  if (lead.value !== undefined) { hit = fromCache(); if (hit) return view(hit); }
  if (!lead.lead) return { ok: false, error: 'busy' };
  try {
    var eo = {};
    var data = npCall_('getWarehouses', { CityRef: cityRef, FindByString: q, Limit: '30' }, { noCache: true, errOut: eo });
    if (!data) return npFailOut_({ ok: false, error: 'np_error' }, eo);
    var raw = [];
    data.forEach(function (w) {
      if (!w || !w.Description) return;
      raw.push([String(w.Description).slice(0, 140), String(w.Number || ''), String(w.CategoryOfWarehouse || '') === 'Postomat' ? 1 : 0]);
    });
    npCachePut_(ck, JSON.stringify(raw), raw.length ? NP_TTL_LONG : NP_TTL_EMPTY);
    return view(raw);
  } finally {
    lead.done();
  }
}

/* ------------------------------ Разовая настройка этапа 8 ------------------------------ */

/**
 * Меню PAMIR → «Етап 8: створити листи й колонки» (или запуск из редактора). Можно запускать повторно:
 * создаёт только то, чего ещё нет. Существующие данные не трогает.
 */
function setupStage8() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];
  if (!ss.getSheetByName(SHEET_POINTS)) {
    var sheet = ss.insertSheet(SHEET_POINTS);
    var open = '7:00-17:00', off = 'вихідний';
    var map = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('Центральний ринок, Харків');
    sheet.getRange(1, 1, 1, POINT_HEAD.length).setValues([POINT_HEAD]).setFontWeight('bold');
    sheet.getRange(2, 1, 2, POINT_HEAD.length).setValues([
      ['Точка 1 — критий павільйон', 'Точка 1 — крытый павильон', SHOP_DEFAULTS.PICKUP_ADDRESS_UA, SHOP_DEFAULTS.PICKUP_ADDRESS_RU,
        'Ряд 3, місце 12', 'Ряд 3, место 12', 'Від головного входу — третій ряд ліворуч', 'От главного входа — третий ряд слева',
        off, open, open, open, open, open, open, '', map, '', '', 'так'],
      ['Точка 2 — критий павільйон', 'Точка 2 — крытый павильон', SHOP_DEFAULTS.PICKUP_ADDRESS_UA, SHOP_DEFAULTS.PICKUP_ADDRESS_RU,
        'Ряд 5, місце 7', 'Ряд 5, место 7', 'Від головного входу — п’ятий ряд праворуч', 'От главного входа — пятый ряд справа',
        off, open, open, open, open, open, open, '', map, '', '', 'так']
    ]);
    sheet.setFrozenRows(1);
    done.push('лист «Точки» (з прикладом — замініть на свої дані)');
  }
  if (!ss.getSheetByName(SHEET_REVIEWS)) { ensureReviewsSheet_(); done.push('лист «Відгуки»'); }
  if (!ss.getSheetByName(SHEET_CARTS)) { ensureCartsSheet_(); done.push('лист «Кошики»'); }

  var products = ss.getSheetByName(SHEET_PRODUCTS);
  if (products) {
    var pcol = mapHeaders_(products.getRange(1, 1, 1, products.getLastColumn()).getValues()[0], PRODUCT_COLS);
    [['sort', 'Сорт'], ['harvest', 'Урожай'], ['origin', 'Походження'], ['fresh', 'Свіжа поставка'], ['hint', 'Підказка до ваги'],
      ['hintRu', 'Подсказка к весу'], ['packPrices', 'Ціни фасувань']].forEach(function (c) {
      if (pcol[c[0]] >= 0) return;
      products.getRange(1, products.getLastColumn() + 1).setValue(c[1]).setFontWeight('bold');
      done.push('колонка «' + c[1] + '» у «Товари»');
    });
  }
  var orders = ensureOrdersSheet_();
  if (orderCols_(orders).ttn < 0) {
    orders.getRange(1, orders.getLastColumn() + 1).setValue('ТТН').setFontWeight('bold');
    done.push('колонка «ТТН» у «Замовлення»');
  }
  clearCatalogCache_();
  var text = done.length ? 'Готово, створено:\n• ' + done.join('\n• ') : 'Усе вже створено раніше, нічого не змінено.';
  console.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (err) { /* запуск из редактора */ }
  return done;
}

/* ======================================================================== */
/* ЭТАП 8, волна 2а · А4: архив товаров, удаление категорий и админов        */
/* ======================================================================== */
/*
 * Товар удаляется в два шага: «В архів» (строка переезжает из «Товари» в «Архів товарів») и
 * «Видалити назавжди» (строка стирается из архива). Из архива товар можно вернуть — «Відновити».
 * Заказы в листе «Замовлення» не меняются: состав там записан текстом.
 */

var SHEET_ARCHIVE = 'Архів товарів';
var ARCHIVE_AT = 'Дата архівації';
var ARCHIVE_BY = 'Хто архівував';
var PROP_DELETED_IDS = 'DELETED_IDS';  // ID товаров, удалённых навсегда (через запятую). Не секрет.
var PROP_ID_MAX = 'PRODUCT_ID_MAX';    // {"NUT":12}: самый большой номер, который уже выдавался в категории

/** Ключи колонок по заголовкам: по ним строка переносится между «Товари» и архивом. Колонки без заголовка получают ключ «#N». */
function headerKeys_(row) {
  var seen = {};
  return row.map(function (h) {
    var k = String(h === null || h === undefined ? '' : h).replace(/\s+/g, ' ').trim().toLowerCase();
    seen[k] = (seen[k] || 0) + 1;
    return !k || seen[k] > 1 ? k + '#' + seen[k] : k;
  });
}

/** Значение переносится как есть: текст остаётся текстом (не превращается в формулу, число или дату). */
function keepCell_(v) {
  return typeof v === 'string' && v !== '' ? '\'' + v : (v === null || v === undefined ? '' : v);
}

function headRow_(sheet) {
  return sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0];
}

/** Лист «Архів товарів»: те же колонки, что в «Товари», плюс дата и кто архивировал. Новые колонки «Товари» добавляются в конец. */
function ensureArchiveSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var products = ss.getSheetByName(SHEET_PRODUCTS);
  var pHead = products ? headRow_(products) : [];
  var sheet = ss.getSheetByName(SHEET_ARCHIVE);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_ARCHIVE);
    var head = pHead.filter(function (h) { return String(h).trim() !== ''; }).concat([ARCHIVE_AT, ARCHIVE_BY]);
    sheet.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    return sheet;
  }
  var have = {};
  headerKeys_(headRow_(sheet)).forEach(function (k) { have[k] = true; });
  var pKeys = headerKeys_(pHead);
  pHead.concat([ARCHIVE_AT, ARCHIVE_BY]).forEach(function (title, i) {
    var k = i < pKeys.length ? pKeys[i] : String(title).toLowerCase();
    if (!String(title).trim() || k.indexOf('#') >= 0 || have[k]) return;
    sheet.getRange(1, sheet.getLastColumn() + 1).setValue(title).setFontWeight('bold');
    have[k] = true;
  });
  return sheet;
}

/** fresh = true — мимо памяти запроса: когда значение читают, чтобы тут же изменить и записать. */
function propRead_(props, key, fresh) {
  return fresh && typeof props.fresh === 'function' ? props.fresh(key) : props.getProperty(key);
}

function deletedIds_(props, fresh) {
  props = props || scriptProps_();
  return String(propRead_(props, PROP_DELETED_IDS, fresh) || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
}

function deletedIdSet_() {
  var set = {};
  try { deletedIds_().forEach(function (id) { set[id] = true; }); } catch (err) { console.warn('deleted ids: ' + err); }
  return set;
}

function idMax_(props, fresh) {
  var o = {};
  try { o = JSON.parse(propRead_(props, PROP_ID_MAX, fresh) || '{}') || {}; } catch (err) { o = {}; }
  return o;
}

/** Запоминает ID удалённого навсегда товара: новый товар такой ID уже не получит. */
function rememberDeletedId_(id) {
  var props = scriptProps_();
  var list = deletedIds_(props, true);
  if (list.indexOf(id) < 0) list.push(id);
  var text = list.join(',');
  while (text.length > 8500 && list.length > 1) { list.shift(); text = list.join(','); } // лимит свойства — 9 КБ; номера всё равно хранит PRODUCT_ID_MAX
  props.setProperty(PROP_DELETED_IDS, text);
  var m = id.match(/^([A-Z0-9]+)-(\d+)$/);
  if (m) {
    var max = idMax_(props, true), n = parseInt(m[2], 10);
    if (!(max[m[1]] >= n)) { max[m[1]] = n; props.setProperty(PROP_ID_MAX, JSON.stringify(max)); }
  }
}

/** Наибольший номер с этим префиксом среди архивных и удалённых навсегда товаров. */
function reservedIdMax_(prefix) {
  var max = 0;
  try {
    var saved = Number(idMax_(scriptProps_(), true)[prefix]) || 0;
    max = Math.max(max, saved);
    deletedIds_(null, true).forEach(function (id) {
      var d = id.match(/^([A-Z0-9]+)-(\d+)$/);
      if (d && d[1] === prefix) max = Math.max(max, parseInt(d[2], 10));
    });
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ARCHIVE);
    if (sheet && sheet.getLastRow() > 1) {
      var values = sheet.getDataRange().getValues();
      var col = mapHeaders_(values[0], PRODUCT_COLS);
      for (var r = 1; r < values.length; r++) {
        var m = cell_(values[r], col.id).match(/^([A-Z0-9]+)-(\d+)$/);
        if (m && m[1] === prefix) max = Math.max(max, parseInt(m[2], 10));
      }
    }
  } catch (err) {
    console.error('reserved id: ' + safeErr_(err, true));
  }
  return max;
}

/** Архив для панели: те же клиентские поля, что у списка товаров (служебные колонки не читаются), плюс дата и кто архивировал. */
function listArchive_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ARCHIVE);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, items: [] };
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], PRODUCT_COLS);
  var keys = headerKeys_(values[0]);
  var atCol = keys.indexOf(ARCHIVE_AT.toLowerCase()), byCol = keys.indexOf(ARCHIVE_BY.toLowerCase());
  var items = [];
  for (var r = values.length - 1; r >= 1; r--) { // последние архивированные — сверху
    var p = adminProduct_(values[r], col);
    if (!p.id) continue;
    var d = atCol >= 0 ? values[r][atCol] : '';
    var isDate = Object.prototype.toString.call(d) === '[object Date]' && !isNaN(d.getTime());
    p.at = isDate ? Utilities.formatDate(d, 'Europe/Kiev', 'dd.MM.yyyy') : String(d || '');
    p.by = cell_(values[r], byCol);
    items.push(p);
  }
  return { ok: true, items: items };
}

/** «В архів»: строка товара переносится из «Товари» в «Архів товарів». С витрины товар пропадает. */
function archiveProduct_(id) {
  id = String(id || '').trim();
  if (!id) return { ok: false, error: 'bad_form' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCTS);
    var values = sheet.getDataRange().getValues();
    var col = productCols_(sheet, values[0]);
    var r = -1;
    for (var i = 1; i < values.length; i++) if (cell_(values[i], col.id) === id) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' };
    var name = cell_(values[r], col.nameUa);

    var arch = ensureArchiveSheet_();
    var aHead = headRow_(arch);
    var at = {};
    headerKeys_(aHead).forEach(function (k, j) { at[k] = j; });
    var row = aHead.map(function () { return ''; });
    headerKeys_(values[0]).forEach(function (k, j) {
      if (k.indexOf('#') < 0 && at[k] !== undefined) row[at[k]] = keepCell_(values[r][j]);
    });
    var atCol = at[ARCHIVE_AT.toLowerCase()], byCol = at[ARCHIVE_BY.toLowerCase()];
    if (atCol !== undefined) row[atCol] = new Date();
    if (byCol !== undefined) row[byCol] = keepCell_(clean_(actor_ ? actor_.name : 'система', 80));
    // Сначала строка появляется в архиве, и только потом исчезает из «Товари»: при сбое товар не потеряется.
    arch.appendRow(row);
    if (atCol !== undefined) arch.getRange(arch.getLastRow(), atCol + 1).setNumberFormat('dd.MM.yyyy HH:mm');
    SpreadsheetApp.flush();
    sheet.deleteRow(r + 1);
    SpreadsheetApp.flush();
    clearCatalogCache_();
    logAction_('Товар: в архів', id + ' ' + name, 'на вітрині', 'в архіві');
    return { ok: true, id: id, name: name };
  } finally {
    lock.releaseLock();
  }
}

/** Формулы (маржа, цена за 100 г и т. п.) в новой строке повторяют формулы строки выше — как при протягивании в таблице. */
function copyRowFormulas_(sheet, fromRow, toRow) {
  try {
    if (fromRow < 2) return;
    var n = sheet.getLastColumn();
    var src = sheet.getRange(fromRow, 1, 1, n);
    if (typeof src.getFormulasR1C1 !== 'function') return;
    var f = src.getFormulasR1C1()[0];
    for (var c = 0; c < n; c++) if (f[c]) sheet.getRange(toRow, c + 1).setFormulaR1C1(f[c]);
  } catch (err) {
    console.warn('formulas: ' + err);
  }
}

/** «Відновити»: строка возвращается из архива в конец листа «Товари», товар снова на витрине с прежними данными. */
function restoreProduct_(id) {
  id = String(id || '').trim();
  if (!id) return { ok: false, error: 'bad_form' };
  var result;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var arch = ss.getSheetByName(SHEET_ARCHIVE);
    if (!arch || arch.getLastRow() < 2) return { ok: false, error: 'not_found' };
    var aValues = arch.getDataRange().getValues();
    var aCol = mapHeaders_(aValues[0], PRODUCT_COLS);
    var r = -1;
    for (var i = aValues.length - 1; i >= 1; i--) if (cell_(aValues[i], aCol.id) === id) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' };

    var sheet = ss.getSheetByName(SHEET_PRODUCTS);
    var pValues = sheet.getDataRange().getValues();
    var col = productCols_(sheet, pValues[0]);
    for (var k = 1; k < pValues.length; k++) if (cell_(pValues[k], col.id) === id) return { ok: false, error: 'exists' }; // товар с таким ID уже есть в «Товари»
    var at = {};
    headerKeys_(pValues[0]).forEach(function (key, j) { at[key] = j; });
    var row = pValues[0].map(function () { return ''; });
    headerKeys_(aValues[0]).forEach(function (key, j) {
      if (key.indexOf('#') < 0 && at[key] !== undefined) row[at[key]] = keepCell_(aValues[r][j]);
    });
    var lastRow = sheet.getLastRow();
    sheet.appendRow(row);
    var newRow = sheet.getLastRow();
    copyRowFormulas_(sheet, lastRow, newRow);
    SpreadsheetApp.flush();
    arch.deleteRow(r + 1);
    SpreadsheetApp.flush();
    clearCatalogCache_();
    var fresh = sheet.getRange(newRow, 1, 1, sheet.getLastColumn()).getValues()[0];
    result = { ok: true, product: adminProduct_(fresh, col) };
    logAction_('Товар: відновлено з архіву', id + ' ' + result.product.ua, 'в архіві', 'на вітрині');
  } finally {
    lock.releaseLock();
  }
  // Подписки «Повідомити, коли з’явиться» на этот товар снова действуют. Сбой рассылки восстановление не отменяет.
  if (result.product.stock) {
    try { notifyBackInStock_(); } catch (err) { console.error('back in stock: ' + safeErr_(err, true)); }
  }
  return result;
}

/** «Видалити назавжди»: строка стирается из архива. Отменить нельзя. ID запоминается и новому товару не достанется. */
function purgeProduct_(id) {
  id = String(id || '').trim();
  if (!id) return { ok: false, error: 'bad_form' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var arch = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ARCHIVE);
    if (!arch || arch.getLastRow() < 2) return { ok: false, error: 'not_found' };
    var values = arch.getDataRange().getValues();
    var col = mapHeaders_(values[0], PRODUCT_COLS);
    var r = -1;
    for (var i = values.length - 1; i >= 1; i--) if (cell_(values[i], col.id) === id) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' }; // удалить навсегда можно только то, что уже лежит в архиве
    var name = cell_(values[r], col.nameUa);
    rememberDeletedId_(id);
    arch.deleteRow(r + 1);
    SpreadsheetApp.flush();
    logAction_('Товар: видалено назавжди', id + ' ' + name, 'в архіві', 'видалено');
    return { ok: true, id: id, name: name };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Удаление категории. Пустая удаляется сразу. Если в ней есть товары (включая скрытые) — нужен moveTo:
 * код категории, куда их перенести. Архивные товары категорию не держат.
 */
function deleteCategory_(codeRaw, moveToRaw) {
  var code = String(codeRaw || '').trim().toUpperCase();
  var moveTo = String(moveToRaw || '').trim().toUpperCase();
  if (!code) return { ok: false, error: 'bad_form' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_CATEGORIES);
    if (!sheet) return { ok: false, error: 'not_found' };
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], CATEGORY_COLS);
    var r = -1;
    for (var i = 1; i < values.length; i++) if (cell_(values[i], col.code).toUpperCase() === code) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' };
    var cats = listCategoriesAdmin_();
    var mine = null, target = null;
    var byName = {}, byCode = {};
    cats.forEach(function (c) {
      var cc = c.code.toUpperCase();
      if (cc === code) mine = c;
      if (moveTo && cc === moveTo) target = c;
      byName[c.ua.toLowerCase()] = cc;
      byName[c.ru.toLowerCase()] = cc;
      byCode[cc] = true;
    });
    if (!mine) return { ok: false, error: 'not_found' };

    // Товары категории ищем так же, как витрина: по названию, иначе по префиксу ID.
    var ps = ss.getSheetByName(SHEET_PRODUCTS);
    var pc = productCols_(ps);
    var pv = ps.getDataRange().getValues();
    var rows = [];
    for (var k = 1; k < pv.length; k++) {
      var id = cell_(pv[k], pc.id);
      if (!id) continue;
      var found = byName[cell_(pv[k], pc.catUa).toLowerCase()] || byName[cell_(pv[k], pc.catRu).toLowerCase()];
      if (!found) { var prefix = id.split('-')[0].toUpperCase(); if (byCode[prefix]) found = prefix; }
      if (found === code) rows.push(k);
    }
    if (rows.length) {
      if (!moveTo) return { ok: false, error: 'not_empty', count: rows.length };
      if (!target || target.code.toUpperCase() === code || pc.catUa < 0) return { ok: false, error: 'bad_form' };
      rows.forEach(function (row) {
        ps.getRange(row + 1, pc.catUa + 1).setValue(safeCell_(target.ua));
        if (pc.catRu >= 0) ps.getRange(row + 1, pc.catRu + 1).setValue(safeCell_(target.ru));
      });
    }
    sheet.deleteRow(r + 1);
    SpreadsheetApp.flush();
    clearCatalogCache_();
    logAction_('Категорія: видалено', code + ' ' + mine.ua, rows.length ? 'товарів: ' + rows.length : 'порожня',
      rows.length ? 'товари перенесено в «' + target.ua + '»' : 'видалено');
    return { ok: true, categories: listCategoriesAdmin_(), moved: rows.length };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Удаление админа: стирается его строка в листе «Адміни». Правила те же, что при отключении:
 * владельца удалить нельзя, себя нельзя, полных админов удаляет только владелец.
 * Админа, который записан только в ADMIN_CHAT_IDS, панель не удаляет: Script Properties меняют вручную.
 */
function deleteAdmin_(me, body, props, token) {
  var id = String(body.id || '');
  var target = null;
  adminList_(props).forEach(function (a) { if (a.id === id) target = a; });
  if (!target) return { ok: false, error: 'not_found' };
  if (target.role === 'owner') return { ok: false, error: 'owner_locked' };
  if (target.id === me.id) return { ok: false, error: 'self' };
  if (target.src !== 'sheet') return { ok: false, error: 'in_props' };
  if (target.role === 'admin' && me.role !== 'owner') return { ok: false, error: 'owner_only' };
  if (me.role !== 'owner' && target.active && Object.keys(target.perms).some(function (k) { return !me.perms[k]; })) {
    return { ok: false, error: 'no_perm', need: 'grant' }; // забрать можно только те права, которые есть у самого
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ADMINS);
    if (!sheet) return { ok: false, error: 'not_found' };
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], ADMIN_COLS);
    var r = -1;
    for (var i = 1; i < values.length; i++) if (cell_(values[i], col.id) === id) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' };
    sheet.deleteRow(r + 1);
    SpreadsheetApp.flush();
    adminsMemo_ = null;
  } finally {
    lock.releaseLock();
  }
  var still = adminIds_(props).indexOf(id) >= 0; // chat id есть ещё и в ADMIN_CHAT_IDS — доступ у человека остаётся
  var label = (target.name || 'id ' + id) + (target.username ? ' ' + target.username : '');
  var was = target.active ? permsText_(target.role, target.perms) : 'вимкнено';
  logAction_('Адміни: видалено', label, was, still ? 'рядок видалено; доступ лишився через ADMIN_CHAT_IDS' : 'видалено');
  notifyOwner_(props, token, (actor_ ? actor_.name : 'Адмін') + ' видалив адміна: ' + label + ', id ' + id + '\nБуло: ' + was +
    (still ? '\nУвага: цей chat id записаний у ADMIN_CHAT_IDS, тому доступ у нього лишився.' : ''));
  if (!still) setAdminCommands_(token, id, false);
  var out = listAdmins_(props);
  out.still = still;
  return out;
}

/** Меню PAMIR → «Етап 8.2: створити листи…» (или запуск из редактора). Можно запускать повторно: существующие данные не трогает. */
function setupWave2a() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];
  if (!ss.getSheetByName(SHEET_ARCHIVE)) { ensureArchiveSheet_(); done.push('лист «' + SHEET_ARCHIVE + '»'); }
  if (!ss.getSheetByName(SHEET_CLIENTS)) { ensureClientsSheet_(); done.push('лист «' + SHEET_CLIENTS + '»'); }
  var text = done.length ? 'Готово, створено:\n• ' + done.join('\n• ') : 'Усе вже створено раніше, нічого не змінено.';
  console.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (err) { /* запуск из редактора */ }
  return done;
}

/* ======================================================================== */
/* ЭТАП 8, волна 2а · А5: лист «Клієнти»                                     */
/* ======================================================================== */
/*
 * Кто пользуется ботом: заполняется с /start, заказов и открытия магазина. Нужен для рассылки (выпуск 2б),
 * собирать начинаем сразу. Наружу (витрине, API) этот лист не отдаётся.
 */

var SHEET_CLIENTS = 'Клієнти';
var CLIENT_HEAD = ['Chat id', 'Ім\'я', 'Мова', 'Перший вхід', 'Останній вхід', 'Відписка', 'Заблокував бота'];
var CLIENT_COLS = { id: ['chat id'], name: ['ім\'я', 'ім’я'], lang: ['мова'], first: ['перший вхід'], last: ['останній вхід'],
  unsub: ['відписка'], blocked: ['заблокував'],
  mailId: ['остання розсилка'], mailAt: ['дата останньої розсилки'], // необязательные: появляются при первой рассылке
  src: ['=джерело'], // необязательная (выпуск 9Б): первый источник клиента
  lastMsg: ['=останнє повідомлення'], // необязательные (волна Б2, блок 3): когда бот последний раз писал не по заказу; ответ клиента на «Як вам замовлення?»
  fuWait: ['=очікуємо відповідь'] };
var CLIENT_TOUCH_SEC = 6 * 3600; // «Останній вхід» обновляется не чаще раза в 6 часов: магазин не должен тормозить из-за записи в таблицу

function ensureClientsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_CLIENTS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_CLIENTS);
    sheet.getRange(1, 1, 1, CLIENT_HEAD.length).setValues([CLIENT_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('@');
    sheet.getRange('D:E').setNumberFormat('dd.MM.yyyy HH:mm');
  }
  return sheet;
}

/**
 * Проверки touchClient_ без записи: только личные чаты, метка источника, «недавно уже писали». Возвращает запись отметки или null.
 * В кэш пишутся те же ключи cl_/cls_, что и раньше.
 */
function touchPrep_(user, lang, sure, src) {
  var uid = String(user && user.id !== undefined && user.id !== null ? user.id : '').trim();
  if (!/^\d+$/.test(uid)) return null; // только личные чаты
  var cache = CacheService.getScriptCache();
  src = srcLabel_(src, null, true); // источник — только проверенная метка из src_list; пишется один раз (первый), не перезаписывается
  if (src && cache.get('cls_' + uid)) src = ''; // источник этому человеку уже записывали недавно
  if (!sure && !src && cache.get('cl_' + uid)) return null;
  cache.put('cl_' + uid, '1', CLIENT_TOUCH_SEC);
  if (src) cache.put('cls_' + uid, '1', CLIENT_TOUCH_SEC);
  return {
    id: uid, fn: clean_(user.first_name, 60), ln: clean_(user.last_name, 60), lc: clean_(user.language_code, 8),
    lang: lang === 'ru' || lang === 'ua' ? lang : '', sure: !!sure, src: src, at: Date.now()
  };
}

/**
 * Пачка строк в лист «Події» (под блокировкой скрипта — её держит вызывающий). rows: [Date, uid, sid, name, id, v].
 * Ротация листа — отдельным шагом (trimEventsSheet_): сбой ротации не отменяет уже записанные строки. skipTrim = true — ротацию делает вызывающий;
 * тогда возвращается лист (или null). Иначе ротация делается здесь, её ошибка только в журнал.
 */
function writeEventRows_(rows, skipTrim) {
  if (!rows.length) return null;
  var sheet = ensureEventsSheet_();
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, EVENT_HEADERS.length).setValues(rows);
  if (skipTrim) return sheet;
  try { trimEventsSheet_(sheet); } catch (err) { console.warn('events trim: ' + safeErr_(err)); }
  return null;
}

/** Лист не растёт бесконечно: самые старые строки удаляются. */
function trimEventsSheet_(sheet) {
  if (sheet.getLastRow() > EVENTS_KEEP_ROWS + 5000) sheet.deleteRows(2, 5000);
}

/**
 * Записывает клиента или обновляет «Останній вхід». user — объект Telegram (id, first_name, last_name, language_code).
 * lang — язык, выбранный в магазине ('ua' | 'ru'); sure = true — язык известен точно (заказ), он заменяет догадку по Telegram.
 * Никогда не бросает исключений: сбой здесь не должен мешать заказу или ответу бота.
 */
function touchClient_(user, lang, sure, src) {
  try {
    var rec = touchPrep_(user, lang, sure, src);
    if (!rec) return;
    src = rec.src;
    var uid = rec.id;
    if (typeof fastMode_ === 'function' && fastMode_()) { // быстрый режим: отметка уходит в буфер; не вышло — отметку заказа пишем сразу, как раньше, остальные отбрасываем
      if (bufferPush_({ c: rec })) return;
      if (!sure) { touchUndo_(rec); return; }
    }
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(5000)) return;
    try {
      var sheet = ensureClientsSheet_();
      var values = sheet.getDataRange().getValues();
      var col = mapHeaders_(values[0], CLIENT_COLS);
      if (col.id < 0) return;
      var r = -1;
      for (var i = 1; i < values.length; i++) if (cell_(values[i], col.id) === uid) { r = i; break; }
      var now = new Date();
      var name = clean_((user.first_name || '') + ' ' + (user.last_name || ''), 60);
      var code = lang === 'ru' || lang === 'ua' ? lang : (String(user.language_code || '').toLowerCase().indexOf('ru') === 0 ? 'ru' : 'ua');
      if (r < 0) {
        var row = [];
        for (var b = 0; b < Math.max(sheet.getLastColumn(), 1); b++) row.push('');
        row[col.id] = '\'' + uid;
        if (col.name >= 0) row[col.name] = safeCell_(name);
        if (col.lang >= 0) row[col.lang] = code;
        if (col.first >= 0) row[col.first] = now;
        if (col.last >= 0) row[col.last] = now;
        if (col.src >= 0 && src) row[col.src] = safeCell_(src);
        sheet.appendRow(row);
        return;
      }
      function set(key, value) { if (col[key] >= 0) sheet.getRange(r + 1, col[key] + 1).setValue(value); }
      if (src && col.src >= 0 && !cell_(values[r], col.src)) set('src', safeCell_(src));
      if (name && name !== cell_(values[r], col.name)) set('name', safeCell_(name));
      if (code !== cell_(values[r], col.lang) && (sure || !cell_(values[r], col.lang))) set('lang', code);
      set('last', now);
      if (cell_(values[r], col.blocked)) set('blocked', ''); // человек снова пришёл — значит, бота разблокировал
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    console.warn('clients: ' + safeErr_(err));
  }
}

/** Отметка «Заблокував бота»: ставится, когда Telegram отказал в доставке (403) или сообщил о блокировке. */
function markClientBlocked_(chatId, blocked) {
  try {
    var uid = String(chatId);
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CLIENTS);
    if (!sheet || sheet.getLastRow() < 2 || !/^\d+$/.test(uid)) return;
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], CLIENT_COLS);
    if (col.id < 0 || col.blocked < 0) return;
    var want = blocked ? 'так' : '';
    for (var i = 1; i < values.length; i++) {
      if (cell_(values[i], col.id) !== uid) continue;
      if (cell_(values[i], col.blocked) !== want) sheet.getRange(i + 1, col.blocked + 1).setValue(want);
      return;
    }
  } catch (err) {
    console.warn('clients blocked: ' + err);
  }
}

/** Telegram сообщает, что человек заблокировал (kicked) или снова включил (member) бота. */
function handleChatMember_(m) {
  if (!m || !m.chat || m.chat.type !== 'private' || !m.new_chat_member) return;
  var status = String(m.new_chat_member.status);
  if (status === 'kicked') markClientBlocked_(m.chat.id, true);
  else if (status === 'member') markClientBlocked_(m.chat.id, false);
}

/* ======================================================================== */
/* Скорость админ-панели: свойства скрипта одним обращением, замер времени    */
/* ======================================================================== */

/**
 * Свойства скрипта. Все свойства читаются одним обращением (getProperties) и держатся в памяти до конца запроса:
 * раньше каждое getProperty было отдельным обращением к Google, а за один запрос их набиралось до десятка.
 * Запись идёт сразу в настоящие свойства. Секреты по-прежнему живут только в Script Properties.
 */
var propsMemo_ = null;
function scriptProps_() {
  if (propsMemo_) return propsMemo_;
  var real = PropertiesService.getScriptProperties();
  var all = null;
  propsMemo_ = {
    getProperty: function (key) {
      if (!all) all = real.getProperties() || {};
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
    },
    /** Свежее значение мимо памяти: для «прочитал → изменил → записал» под блокировкой (приглашения, ID удалённых товаров). */
    fresh: function (key) {
      var v = real.getProperty(key);
      if (all) { if (v === null || v === undefined) delete all[key]; else all[key] = v; }
      return v;
    },
    setProperty: function (key, value) {
      real.setProperty(key, value);
      if (all) all[key] = String(value);
      return this;
    }
  };
  return propsMemo_;
}

/**
 * Замер времени запроса админ-панели по этапам. Включается свойством скрипта PERF_LOG = 1 (по умолчанию выключен).
 * Когда включён: строка «PERF …» пишется в журнал выполнений (Apps Script → Executions), а панель получает те же числа
 * в поле _t и показывает их внизу экрана. В ответе только длительности в миллисекундах, никаких данных.
 */
var perf_ = null;
function perfStart_(label) {
  var now = Date.now();
  perf_ = { label: label, t0: now, last: now, marks: [] };
}
function perfMark_(name) {
  if (!perf_) return;
  var now = Date.now();
  perf_.marks.push([name, now - perf_.last]);
  perf_.last = now;
}
function perfEnd_(out) {
  var p = perf_;
  perf_ = null;
  if (!p) return;
  try {
    if (scriptProps_().getProperty('PERF_LOG') !== '1') return;
    var total = Date.now() - p.t0;
    console.log('PERF ' + p.label + ' ' + total + ' ms | ' + p.marks.map(function (m) { return m[0] + ' ' + m[1]; }).join(' | '));
    if (p.admin && out && typeof out === 'object') out._t = { total: total, marks: p.marks }; // тому, кто не прошёл проверку прав, замеры не уходят
  } catch (err) {
    console.warn('perf: ' + err);
  }
}

/* ======================================================================== */
/* ЭТАП 8, волна 2б · Б3: отметка «Оплачено»                                 */
/* ======================================================================== */
/*
 * Оплату отмечает админ вручную (перевод на карту, наличные). Колонка «Оплата: статус» в листе «Замовлення»
 * появляется сама при первой отметке. Номер карты нигде не хранится: ни в коде, ни в таблице, ни на витрине.
 */

var PAID_HEAD = 'Оплата: статус';
var PAID_UA = { unpaid: 'не оплачено', paid: 'оплачено', refund: 'повернено' };

/** Значение ячейки → код. Пусто и всё непонятное — «не оплачено». */
function paidCode_(v) {
  var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  if (/^(оплачен|сплачен|paid)/.test(s)) return 'paid';
  if (/^(поверн|возвра|refund)/.test(s)) return 'refund';
  return 'unpaid';
}

/**
 * Меняет статус оплаты заказа. state: paid | unpaid | refund.
 * Клиенту сообщение «Оплату отримали» уходит один раз за всю жизнь заказа (отметка pd в служебной ячейке):
 * повторное нажатие и «оплачено → не оплачено → оплачено» второго сообщения не шлют.
 */
function setOrderPaid_(num, state, token, extraTarget) {
  if (!PAID_UA[state]) return { ok: false, error: 'bad_form' };
  var found, first = false, was;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    found = findOrder_(num);
    if (!found) return { ok: false, error: 'not_found' };
    var sheet = found.sheet, col = found.col;
    if (col.paid < 0) { // колонка необязательная: появляется после «Службове» и «ТТН» при первой отметке
      col.paid = sheet.getLastColumn();
      sheet.getRange(1, col.paid + 1).setValue(PAID_HEAD).setFontWeight('bold');
    }
    was = paidCode_(found.o.paid);
    if (was === state) return { ok: true, same: true, paid: state, told: null };
    sheet.getRange(found.rowIndex, col.paid + 1).setValue(PAID_UA[state]);
    if (state === 'paid' && col.svc >= 0) {
      var sv = {};
      try { sv = JSON.parse(found.o.svc || '{}') || {}; } catch (err) { sv = null; } // служебная ячейка испорчена — клиенту не пишем, чтобы не написать дважды
      if (sv && !sv.pd) {
        sv.pd = Date.now();
        found.o.svc = JSON.stringify(sv);
        sheet.getRange(found.rowIndex, col.svc + 1).setValue(found.o.svc);
        first = true;
      }
    }
    SpreadsheetApp.flush();
    logAction_('Замовлення: оплата', num, PAID_UA[was], PAID_UA[state]);
  } finally {
    lock.releaseLock();
  }
  var o = found.o;
  o.paid = PAID_UA[state];
  var targets = [];
  try { targets = (JSON.parse(o.svc || '{}').m) || []; } catch (err) { targets = []; }
  if (extraTarget && !targets.some(function (t) { return String(t[0]) === String(extraTarget[0]) && t[1] === extraTarget[1]; })) targets.push(extraTarget);
  var text = adminText_(o, ''), kb = adminKeyboard_(o.num);
  tgAll_(token, targets.map(function (t) {
    return ['editMessageText', { chat_id: t[0], message_id: t[1], text: text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb }];
  }));
  var told = null;
  if (first && o.uid && String(o.source).indexOf('test') < 0) {
    told = !!tg_(token, 'sendMessage', { chat_id: o.uid, text: o.lang === 'ru'
      ? 'Оплату за заказ ' + o.num + ' получили. Спасибо!' : 'Оплату за замовлення ' + o.num + ' отримали. Дякуємо!' }).ok;
  }
  return { ok: true, paid: state, told: told };
}

/**
 * Платёжный провайдер — заглушка с интерфейсом. Договора с провайдером нет, оплата «Онлайн» на витрине скрыта.
 * Когда появится договор: реализовать три функции ниже и добавить способ оплаты в настройки.
 */
var PayProvider_ = {
  enabled: false,
  /** Создать платёж по заказу. Должен вернуть { ok, url, id }. */
  create: function (order) { return { ok: false, error: 'not_configured' }; },
  /** Проверить статус платежа. Должен вернуть { ok, paid }. */
  status: function (paymentId) { return { ok: false, error: 'not_configured' }; },
  /** Принять уведомление провайдера (callback): проверить подпись и вызвать setOrderPaid_. */
  callback: function (e) { return { ok: false, error: 'not_configured' }; }
};

/* ======================================================================== */
/* ЭТАП 8, волна 2б · Б2: опт                                                */
/* ======================================================================== */
/*
 * Оптовые цены видит только одобренный оптовик. В общий каталог они не попадают: оптовик получает их отдельным
 * запросом по подписи Telegram, а его статус проверяется при каждом запросе и каждом заказе.
 */

var SHEET_WH_APPS = 'Опт-заявки';
var WH_APP_HEAD = ['ID', 'Дата', 'Telegram user id', '@username', 'Тип бізнесу', 'Назва', 'Місто', 'Контактна особа', 'Телефон',
  'Категорії', 'Обсяг', 'Як часто', 'Коментар', 'Статус', 'Хто вирішив', 'Мова', 'Службове'];
var WA = { id: 0, date: 1, uid: 2, username: 3, type: 4, name: 5, city: 6, contact: 7, phone: 8, cats: 9, volume: 10, freq: 11, comment: 12, status: 13, by: 14, lang: 15, svc: 16 };
var WA_NEW = 'нова', WA_WORK = 'в роботі', WA_OK = 'схвалено', WA_NO = 'відхилено';
var SHEET_WH_CLIENTS = 'Оптові клієнти';
var WH_CLIENT_HEAD = ['Telegram user id', 'Контактна особа', 'Назва', 'Місто', 'Телефон', 'Статус', 'Дата', 'Хто вирішив', 'Заявка'];
var WC = { uid: 0, contact: 1, name: 2, city: 3, phone: 4, status: 5, date: 6, by: 7, app: 8 };
var WC_ON = 'активний', WC_OFF = 'відкликано';
var WH_TYPES = { cafe: 'кафе', shop: 'магазин', office: 'офіс', other: 'інше' };
var MAX_WH_APPS_PER_DAY = 3;

/**
 * Минимальный объём для оптовой цены. t — тип товара (w — весовой, иначе упаковка или штука).
 * Число из колонки «Опт: мін, кг» главнее текста. Возвращает { n, unit: 'kg' | 'pcs' } или null, если понять нельзя.
 *   «5» → 5 кг для весового, 5 упаковок для остальных; «від 5 кг», «от 5кг», «5,5 кг» → кг; «500 г» → 0,5 кг;
 *   «10 шт», «10 уп», «10 упаковок» → штуки. Единица не подходит к типу товара или числа нет → null.
 */
function parseWhMin_(t, numCell, textCell) {
  var kg = t === 'w';
  var n = typeof numCell === 'number' ? numCell : (String(numCell === null || numCell === undefined ? '' : numCell).trim() ? toNum_(numCell) : 0);
  if (n > 0) return { n: kg ? n : Math.ceil(n), unit: kg ? 'kg' : 'pcs' };
  var s = String(textCell === null || textCell === undefined ? '' : textCell).toLowerCase().replace(/[\s ]+/g, ' ').trim();
  var m = s.match(/(\d+(?:[.,]\d+)?)\s*([a-zа-яіїєґ]*)/);
  if (!m) return null;
  var v = parseFloat(m[1].replace(',', '.'));
  if (!(v > 0)) return null;
  var u = m[2];
  if (!u) return { n: kg ? v : Math.ceil(v), unit: kg ? 'kg' : 'pcs' };
  if (/^(кг|kg|кіло|кило)/.test(u)) return kg ? { n: v, unit: 'kg' } : null;
  if (/^(г|гр|g|грам\S*|грамм\S*)$/.test(u)) return kg ? { n: v / 1000, unit: 'kg' } : null;
  if (/^(шт|уп|пач|pcs)/.test(u)) return kg ? null : { n: Math.ceil(v), unit: 'pcs' };
  return null;
}

/** Оптовые цены из таблицы: { map: { id: { p, n, u } }, bad: [id, у которых цена есть, а объём не понять] }. Наружу целиком не отдаётся. */
var whMapMemo_ = null;
function wholesaleMap_() {
  if (whMapMemo_) return whMapMemo_;
  var out = { map: {}, bad: [] };
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCTS);
  if (!sheet) return out;
  var values = sheet.getDataRange().getValues();
  var col = productCols_(sheet, values[0]);
  if (col.whPrice < 0) { whMapMemo_ = out; return out; }
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var id = cell_(row, col.id);
    var wh = toNum_(row[col.whPrice]);
    if (!id || !(wh > 0) || out.map[id]) continue;
    var t = priceInfo_(cell_(row, col.type), '', 0, 0).t;
    var min = parseWhMin_(t, col.whMinKg >= 0 ? row[col.whMinKg] : '', cell_(row, col.whMin));
    if (!min) { out.bad.push(id); continue; }
    out.map[id] = { p: Math.round(wh * 100) / 100, n: Math.round(min.n * 1000) / 1000, u: min.unit };
  }
  if (out.bad.length) console.warn('опт: мінімальний обсяг не зрозумілий: ' + out.bad.slice(0, 20).join(', '));
  whMapMemo_ = out;
  return out;
}

/**
 * Годится ли оптовая цена w для товара каталога p: единица та же (кг для весового, упаковка/штука для остальных)
 * и оптовая цена строго ниже розничной за ту же единицу. Оптовая цена не ниже розничной нигде не показывается и не применяется.
 */
function whUsable_(p, w) {
  if (!p || !w || (p.t === 'w') !== (w.u === 'kg')) return false;
  var retail = p.t === 'w' ? Number(p.k) : Number(p.p);
  return retail > 0 && w.p < retail;
}

/** ID товаров каталога, у которых оптовая цена той же единицы не ниже розничной (для проверки каталога). */
function whNotBelowRetail_(products) {
  var map = wholesaleMap_().map, out = [];
  products.forEach(function (p) {
    var w = map[p.id];
    if (!w || (p.t === 'w') !== (w.u === 'kg')) return;
    var retail = p.t === 'w' ? Number(p.k) : Number(p.p);
    if (retail > 0 && w.p >= retail) out.push(p.id);
  });
  return out;
}

/** Оптовая цена одной позиции или 0, если порог объёма не набран. Одинаково считают сервер и витрина. */
function wholesaleUnit_(w, t, grams, have) {
  if (!w || !(have + 1e-9 >= w.n)) return 0;
  if ((t === 'w') !== (w.u === 'kg')) return 0;
  return t === 'w' ? Math.round(w.p * grams / 1000) : Math.round(w.p);
}

function orderIsWh_(o) {
  if (o.wh) return true;
  try { var w = JSON.parse(o.svc || '{}').w; return Array.isArray(w) && w.length > 0; } catch (err) { return false; }
}

function ensureWhSheet_(name, head) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function whRows_(name, width) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
}

/** Действующий оптовик? Проверяется по листу «Оптові клієнти» при каждом запросе и заказе, без кэша. */
function isWholesaler_(uid) {
  uid = String(uid === null || uid === undefined ? '' : uid).trim();
  if (!/^\d+$/.test(uid)) return false;
  return whRows_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD.length).some(function (row) {
    return String(row[WC.uid]).trim() === uid && String(row[WC.status]).trim().toLowerCase() === WC_ON;
  });
}

function whUser_(body) {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) return { error: 'not_configured' };
  var user = body.initData ? verifyInitData_(String(body.initData), token) : null;
  if (!user) return { error: 'bad_auth' };
  return { user: user, uid: String(user.id), token: token };
}

/** Последняя заявка этого человека: её статус показывает экран «Для бізнесу». */
function lastWhApp_(uid) {
  var rows = whRows_(SHEET_WH_APPS, WH_APP_HEAD.length);
  for (var r = rows.length - 1; r >= 0; r--) if (String(rows[r][WA.uid]).trim() === uid) return String(rows[r][WA.status]).trim() || WA_NEW;
  return '';
}

/** Оптовые цены — только одобренному оптовику. Остальным: { wh: false } и статус последней заявки. */
function handleWhPrices_(body) {
  var who = whUser_(body);
  if (who.error) return { ok: false, error: who.error };
  if (!isWholesaler_(who.uid)) return { ok: true, wh: false, app: lastWhApp_(who.uid) };
  var map = wholesaleMap_().map, prices = {};
  JSON.parse(getCatalogJson_()).products.forEach(function (p) { // только товары, которые есть на витрине
    var w = map[p.id];
    if (w && whUsable_(p, w)) prices[p.id] = [w.p, w.n, w.u];
  });
  return { ok: true, wh: true, prices: prices };
}

function nextWhAppId_(rows) {
  var max = 0;
  rows.forEach(function (row) { var m = String(row[WA.id]).match(/^W-(\d+)$/); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  var n = String(max + 1);
  while (n.length < 4) n = '0' + n;
  return 'W-' + n;
}

function whAppText_(a) {
  return '💼 <b>Заявка на опт ' + escHtml_(a.id) + '</b>\nСтатус: <b>' + escHtml_(a.status) + '</b>' + (a.by ? ' (' + escHtml_(a.by) + ')' : '') + '\n\n' +
    'Тип: ' + escHtml_(a.type) + '\nНазва: ' + escHtml_(a.name) + '\nМісто: ' + escHtml_(a.city) +
    '\n👤 ' + (a.uid ? '<a href="tg://user?id=' + a.uid + '">' + escHtml_(a.contact) + '</a>' : escHtml_(a.contact)) + (a.username ? ' (' + escHtml_(a.username) + ')' : '') +
    '\n📞 ' + escHtml_(a.phone) + (a.cats ? '\nКатегорії: ' + escHtml_(a.cats) : '') + (a.volume ? '\nОбсяг: ' + escHtml_(a.volume) : '') +
    (a.freq ? '\nЯк часто: ' + escHtml_(a.freq) : '') + (a.comment ? '\n💬 ' + escHtml_(a.comment) : '');
}

function whAppKeyboard_(a) {
  if (a.status === WA_OK || a.status === WA_NO) return { inline_keyboard: [] };
  var rows = [];
  if (a.status === WA_NEW) rows.push([{ text: '🛠 Взяти в роботу', callback_data: 'wa:' + a.id + ':t' }]);
  rows.push([{ text: '✅ Схвалити як оптового клієнта', callback_data: 'wa:' + a.id + ':a' }]);
  rows.push([{ text: '❌ Відхилити', callback_data: 'wa:' + a.id + ':r' }]);
  return { inline_keyboard: rows };
}

function whAppFromRow_(row) {
  return { id: String(row[WA.id]).trim(), uid: String(row[WA.uid]).trim(), username: String(row[WA.username] || ''), type: String(row[WA.type] || ''),
    name: String(row[WA.name] || ''), city: String(row[WA.city] || ''), contact: String(row[WA.contact] || ''), phone: String(row[WA.phone] || ''),
    cats: String(row[WA.cats] || ''), volume: String(row[WA.volume] || ''), freq: String(row[WA.freq] || ''), comment: String(row[WA.comment] || ''),
    status: String(row[WA.status] || '').trim() || WA_NEW, by: String(row[WA.by] || ''), lang: String(row[WA.lang]).trim() === 'ru' ? 'ru' : 'ua', svc: String(row[WA.svc] || '') };
}

/** Форма «Для бізнесу»: заявка в лист «Опт-заявки» и уведомление админам с правом «Опт». */
function handleWhApply_(body) {
  var who = whUser_(body);
  if (who.error) return { ok: false, error: who.error };
  var props = scriptProps_();
  if (isWholesaler_(who.uid)) return { ok: true, wh: true };
  var a = {
    uid: who.uid, username: who.user.username ? '@' + who.user.username : '',
    type: WH_TYPES[body.type] || '', name: clean_(body.name, 80), city: clean_(body.city, 60), contact: clean_(body.contact, 60),
    phone: String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 16),
    cats: (Array.isArray(body.cats) ? body.cats : []).slice(0, 12).map(function (c) { return clean_(c, 40); }).filter(Boolean).join(', '),
    volume: clean_(body.volume, 80), freq: clean_(body.freq, 80), comment: clean_(body.comment, 300),
    lang: body.lang === 'ru' ? 'ru' : 'ua', status: WA_NEW, by: ''
  };
  if (!a.type || a.name.length < 2 || a.city.length < 2 || a.contact.length < 2 || !/^\+\d{10,15}$/.test(a.phone)) return { ok: false, error: 'bad_form' };
  var rowIndex;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = ensureWhSheet_(SHEET_WH_APPS, WH_APP_HEAD);
    var rows = whRows_(SHEET_WH_APPS, WH_APP_HEAD.length);
    var dayAgo = Date.now() - 24 * 3600 * 1000, mine = 0;
    rows.forEach(function (row) {
      var d = row[WA.date];
      if (String(row[WA.uid]).trim() === who.uid && Object.prototype.toString.call(d) === '[object Date]' && d.getTime() > dayAgo) mine++;
    });
    if (mine >= MAX_WH_APPS_PER_DAY) return { ok: false, error: 'rate_limit' };
    a.id = nextWhAppId_(rows);
    sheet.appendRow([a.id, new Date(), '\'' + a.uid, safeCell_(a.username), a.type, safeCell_(a.name), safeCell_(a.city), safeCell_(a.contact), '\'' + a.phone,
      safeCell_(a.cats), safeCell_(a.volume), safeCell_(a.freq), safeCell_(a.comment), a.status, '', a.lang, '']);
    rowIndex = sheet.getLastRow();
    sheet.getRange(rowIndex, WA.date + 1).setNumberFormat('dd.MM.yyyy HH:mm');
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  touchClient_(who.user, a.lang, true);
  // Уведомления. Заявка уже записана: сбой Telegram не должен её отменять.
  try {
    var sent = [];
    adminList_(props).filter(function (x) { return x.active && x.perms.wh; }).forEach(function (x) {
      var res = tg_(who.token, 'sendMessage', { chat_id: x.id, text: whAppText_(a), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: whAppKeyboard_(a) });
      if (res.ok) sent.push([x.id, res.result.message_id]);
    });
    if (sent.length) SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_WH_APPS).getRange(rowIndex, WA.svc + 1).setValue(JSON.stringify({ m: sent }));
    tg_(who.token, 'sendMessage', { chat_id: who.uid, text: a.lang === 'ru'
      ? '💼 Заявку ' + a.id + ' получили. Ответим здесь, в Telegram.' : '💼 Заявку ' + a.id + ' отримали. Відповімо тут, у Telegram.' });
  } catch (err) {
    console.error('wh notify: ' + safeErr_(err, true));
  }
  return { ok: true, id: a.id };
}

/**
 * Решение по заявке: t — взять в работу, a — одобрить как оптового клиента, r — отклонить.
 * Одна функция для кнопок в Telegram и для панели. Повторное нажатие ничего не меняет и клиенту второй раз не пишет.
 */
function decideWhApp_(id, d, token, extraTarget) {
  var next = { t: WA_WORK, a: WA_OK, r: WA_NO }[d];
  if (!next) return { ok: false, error: 'bad_form' };
  var a, was;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_WH_APPS);
    var rows = whRows_(SHEET_WH_APPS, WH_APP_HEAD.length);
    var r = -1;
    for (var i = rows.length - 1; i >= 0; i--) if (String(rows[i][WA.id]).trim() === id) { r = i; break; }
    if (r < 0) return { ok: false, error: 'not_found' };
    a = whAppFromRow_(rows[r]);
    was = a.status;
    if (was === next) return { ok: true, same: true, status: was };
    if (was === WA_OK || was === WA_NO) return { ok: true, same: true, status: was }; // решение уже принято; отзыв статуса — отдельным действием
    a.status = next;
    a.by = actor_ ? actor_.name : '';
    sheet.getRange(r + 2, WA.status + 1, 1, 2).setValues([[a.status, safeCell_(clean_(a.by, 80))]]);
    if (d === 'a') upsertWholesaler_(a);
    SpreadsheetApp.flush();
    logAction_('Опт: заявка', a.id + ' ' + a.name, was, a.status);
  } finally {
    lock.releaseLock();
  }
  var targets = [];
  try { targets = (JSON.parse(a.svc || '{}').m) || []; } catch (err) { targets = []; }
  if (extraTarget && !targets.some(function (t) { return String(t[0]) === String(extraTarget[0]) && t[1] === extraTarget[1]; })) targets.push(extraTarget);
  var text = whAppText_(a), kb = whAppKeyboard_(a);
  tgAll_(token, targets.map(function (t) {
    return ['editMessageText', { chat_id: t[0], message_id: t[1], text: text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb }];
  }));
  var told = null;
  if (d !== 't' && a.uid) {
    var ru = a.lang === 'ru';
    var msg = { chat_id: a.uid, text: d === 'a'
      ? (ru ? '✅ Заявку ' + a.id + ' одобрили. Оптовые цены уже действуют: откройте магазин и положите в корзину нужный объём.'
            : '✅ Заявку ' + a.id + ' схвалили. Оптові ціни вже діють: відкрийте магазин і покладіть у кошик потрібний обсяг.')
      : (ru ? 'По заявке ' + a.id + ' сейчас не можем предложить оптовые условия. Напишите нам, если хотите обсудить.'
            : 'За заявкою ' + a.id + ' зараз не можемо запропонувати оптові умови. Напишіть нам, якщо хочете обговорити.') };
    var webapp = scriptProps_().getProperty('WEBAPP_URL');
    if (d === 'a' && /^https:\/\//.test(webapp || '')) {
      msg.reply_markup = { inline_keyboard: [[{ text: ru ? '🛒 Открыть магазин' : '🛒 Відкрити магазин', web_app: { url: appUrl_(webapp, 'view=biz') } }]] };
    }
    told = !!tg_(token, 'sendMessage', msg).ok;
  }
  return { ok: true, status: a.status, told: told };
}

/** Одобренная заявка → строка в листе «Оптові клієнти» (или возврат статуса «активний» существующей). Вызывается под блокировкой. */
function upsertWholesaler_(a) {
  var sheet = ensureWhSheet_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD);
  var rows = whRows_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD.length);
  var by = safeCell_(clean_(actor_ ? actor_.name : '', 80));
  for (var r = 0; r < rows.length; r++) {
    if (String(rows[r][WC.uid]).trim() !== a.uid) continue;
    sheet.getRange(r + 2, WC.contact + 1, 1, 8).setValues([[safeCell_(a.contact), safeCell_(a.name), safeCell_(a.city), '\'' + a.phone, WC_ON, new Date(), by, a.id]]);
    return;
  }
  sheet.appendRow(['\'' + a.uid, safeCell_(a.contact), safeCell_(a.name), safeCell_(a.city), '\'' + a.phone, WC_ON, new Date(), by, a.id]);
  sheet.getRange(sheet.getLastRow(), WC.date + 1).setNumberFormat('dd.MM.yyyy HH:mm');
}

/** Отзыв статуса оптовика: цены у него сразу розничные (статус проверяется при каждом запросе и заказе). */
function revokeWholesaler_(uid) {
  uid = String(uid || '').trim();
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_WH_CLIENTS);
    var rows = whRows_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD.length);
    var r = -1;
    for (var i = 0; i < rows.length; i++) if (String(rows[i][WC.uid]).trim() === uid) { r = i; break; }
    if (!sheet || r < 0) return { ok: false, error: 'not_found' };
    if (String(rows[r][WC.status]).trim().toLowerCase() === WC_ON) {
      sheet.getRange(r + 2, WC.status + 1, 1, 3).setValues([[WC_OFF, new Date(), safeCell_(clean_(actor_ ? actor_.name : '', 80))]]);
      SpreadsheetApp.flush();
      logAction_('Опт: статус відкликано', (String(rows[r][WC.name]) || 'id ' + uid) + ', id ' + uid, WC_ON, WC_OFF);
    }
  } finally {
    lock.releaseLock();
  }
  return listWh_();
}

/** Заявки и оптовые клиенты для панели (право «Опт»). */
function listWh_() {
  function day(d) { return Object.prototype.toString.call(d) === '[object Date]' && !isNaN(d.getTime()) ? Utilities.formatDate(d, 'Europe/Kiev', 'dd.MM.yyyy') : String(d || ''); }
  var apps = whRows_(SHEET_WH_APPS, WH_APP_HEAD.length).slice(-100).reverse().map(function (row) {
    var a = whAppFromRow_(row);
    return { id: a.id, date: day(row[WA.date]), type: a.type, name: a.name, city: a.city, contact: a.contact, phone: a.phone, username: a.username,
      cats: a.cats, volume: a.volume, freq: a.freq, comment: a.comment, status: a.status, by: a.by };
  });
  var clients = whRows_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD.length).reverse().map(function (row) {
    return { uid: String(row[WC.uid]).trim(), contact: String(row[WC.contact] || ''), name: String(row[WC.name] || ''), city: String(row[WC.city] || ''),
      phone: String(row[WC.phone] || ''), on: String(row[WC.status]).trim().toLowerCase() === WC_ON ? 1 : 0, date: day(row[WC.date]), by: String(row[WC.by] || ''), app: String(row[WC.app] || '') };
  }).filter(function (c) { return c.uid; });
  return { ok: true, apps: apps, clients: clients };
}

/**
 * «Прайс для бізнесу» сообщением: товары в наличии с оптовой ценой, по категориям. Длинный прайс — несколькими сообщениями.
 * Собирается только из клиентских полей и оптовой цены; служебные колонки (закупка, маржа и т. п.) сюда не попадают.
 */
function whPricelistTexts_(ru) {
  var catalog = JSON.parse(getCatalogJson_());
  var map = wholesaleMap_().map;
  var blocks = [];
  catalog.categories.forEach(function (c) {
    var lines = [];
    catalog.products.forEach(function (p) {
      var w = map[p.id];
      if (p.c !== c.code || !p.a || !w || !whUsable_(p, w)) return;
      var n = String(w.n).replace('.', ',');
      var unit = p.t === 'w' ? (ru ? '₴/кг, от ' + n + ' кг' : '₴/кг, від ' + n + ' кг')
        : p.t === 'u' ? (ru ? '₴/шт, от ' + n + ' шт' : '₴/шт, від ' + n + ' шт') : (ru ? '₴/уп., от ' + n + ' уп.' : '₴/уп., від ' + n + ' уп.');
      lines.push('• ' + ((ru && p.ru) || p.ua) + ' — ' + String(w.p).replace('.', ',') + ' ' + unit);
    });
    if (lines.length) blocks.push('<b>' + escHtml_(ru ? c.ru : c.ua) + '</b>\n' + lines.map(escHtml_).join('\n'));
  });
  if (!blocks.length) return [];
  var head = '💼 <b>' + (ru ? 'Прайс для бизнеса' : 'Прайс для бізнесу') + ' · PAMIR</b> · ' + Utilities.formatDate(new Date(), 'Europe/Kiev', 'dd.MM.yyyy');
  var out = [], cur = head;
  blocks.forEach(function (b) {
    while (b.length > 3500) { // одна очень длинная категория режется по строкам
      var cut = b.lastIndexOf('\n', 3500);
      if (cut < 1) cut = 3500;
      if (cur) { out.push(cur); cur = ''; }
      out.push(b.slice(0, cut));
      b = b.slice(cut + 1);
    }
    if ((cur + '\n\n' + b).length > 3500) { out.push(cur); cur = b; } else cur = cur ? cur + '\n\n' + b : b;
  });
  if (cur) out.push(cur);
  return out;
}

function sendWhPricelist_(token, chatId, ru) {
  var texts = whPricelistTexts_(ru);
  if (!texts.length) {
    tg_(token, 'sendMessage', { chat_id: chatId, text: ru ? 'Сейчас нет товаров с оптовой ценой в наличии.' : 'Зараз немає товарів з оптовою ціною в наявності.' });
    return 0;
  }
  texts.forEach(function (text) { tg_(token, 'sendMessage', { chat_id: chatId, text: text, parse_mode: 'HTML', disable_web_page_preview: true }); });
  return texts.length;
}

/** Кнопка «Надіслати прайс у чат» в магазине: только оптовику, не чаще 3 раз в час. */
function handleWhPricelist_(body) {
  var who = whUser_(body);
  if (who.error) return { ok: false, error: who.error };
  if (!isWholesaler_(who.uid)) return { ok: false, error: 'no_perm' };
  var cache = CacheService.getScriptCache();
  var n = parseInt(cache.get('whpl_' + who.uid), 10) || 0;
  if (n >= 3) return { ok: false, error: 'rate_limit' };
  cache.put('whpl_' + who.uid, String(n + 1), 3600);
  return { ok: true, n: sendWhPricelist_(who.token, who.uid, body.lang === 'ru') };
}

/** Меню PAMIR → «Етап 8.3: створити листи й колонки (опт, розсилка)». Можно запускать повторно: существующие данные не трогает. */
function setupWave2b() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];
  [[SHEET_WH_APPS, WH_APP_HEAD], [SHEET_WH_CLIENTS, WH_CLIENT_HEAD]].forEach(function (s) {
    if (!ss.getSheetByName(s[0])) { ensureWhSheet_(s[0], s[1]); done.push('лист «' + s[0] + '»'); }
  });
  if (!ss.getSheetByName(SHEET_MAIL)) { ensureMailSheet_(); done.push('лист «' + SHEET_MAIL + '»'); }
  var products = ss.getSheetByName(SHEET_PRODUCTS);
  if (products) {
    var pcol = mapHeaders_(headRow_(products), PRODUCT_COLS);
    [['whMinKg', 'Опт: мін, кг'], ['compUa', 'Склад (UA)'], ['compRu', 'Состав (RU)']].forEach(function (c) {
      if (pcol[c[0]] >= 0) return;
      products.getRange(1, products.getLastColumn() + 1).setValue(c[1]).setFontWeight('bold');
      done.push('колонка «' + c[1] + '» у «Товари»');
    });
  }
  var orders = ensureOrdersSheet_();
  if (orderCols_(orders).paid < 0) {
    orders.getRange(1, orders.getLastColumn() + 1).setValue(PAID_HEAD).setFontWeight('bold');
    done.push('колонка «' + PAID_HEAD + '» у «Замовлення»');
  }
  clearCatalogCache_();
  var text = done.length ? 'Готово, створено:\n• ' + done.join('\n• ') : 'Усе вже створено раніше, нічого не змінено.';
  console.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (err) { /* запуск из редактора */ }
  return done;
}

/* ======================================================================== */
/* ЭТАП 8, волна 2б · Б1: рассылка                                           */
/* ======================================================================== */
/*
 * Получатели — лист «Клієнти». Порядок жёсткий и проверяется на сервере: черновик → «Надіслати тільки мені» →
 * подтверждение → отправка. Отправка идёт порциями по триггеру mailJob: после обрыва продолжается с того же места,
 * каждому получателю отметка ставится ДО отправки — второго сообщения он не получит.
 * Отписавшимся и тем, кто заблокировал бота, рассылка не уходит. Сервисные сообщения о заказах отписка не трогает.
 */

var SHEET_MAIL = 'Розсилки';
var MAIL_HEAD = ['ID', 'Створено', 'Хто створив', 'Статус', 'Сегмент', 'Текст (UA)', 'Текст (RU)', 'Фото', 'Кнопка', 'Заплановано (Київ)', 'Хто надіслав',
  'Отримувачів', 'Надіслано', 'Помилки', 'Блокування', 'Пропущено (частота)', 'Натиснули кнопку', 'Замовили за 3 дні', 'Службове'];
var ML = { id: 0, created: 1, by: 2, status: 3, seg: 4, ua: 5, ru: 6, photo: 7, btn: 8, at: 9, sender: 10, total: 11, sent: 12, err: 13, blocked: 14, skipped: 15, clicks: 16, orders: 17, svc: 18 };
var ML_NEW = 'створена', ML_PLAN = 'запланована', ML_RUN = 'йде', ML_DONE = 'завершена', ML_STOP = 'скасована';
var MAIL_SEGMENTS = { all: 'усі клієнти', cat: 'купували категорію', prod: 'купували товар', idle: 'не замовляли 30+ днів', wh: 'оптовики', sub: 'чекають на товар' };
var MAIL_BUTTONS = { none: '', shop: 'Відкрити магазин', prod: 'Відкрити товар', cat: 'Відкрити категорію', rec: 'Відкрити рецепт' };
var MAIL_IDLE_DAYS = 30;
var MAIL_BATCH = 120;          // сообщений за один запуск триггера
var MAIL_RUN_MS = 4 * 60 * 1000; // запуск триггера работает не дольше (лимит Apps Script — 6 минут)
var MAIL_PAUSE_MS = 60;        // пауза между сообщениями: не больше ~15 в секунду, с запасом к лимиту Telegram
var MAIL_ORDER_DAYS = 3;

function ensureMailSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_MAIL);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_MAIL);
    sheet.getRange(1, 1, 1, MAIL_HEAD.length).setValues([MAIL_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.hideColumns(MAIL_HEAD.length);
  }
  return sheet;
}

function mailRows_() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_MAIL);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, MAIL_HEAD.length).getValues();
}

function mailSvc_(row) {
  try { return JSON.parse(String(row[ML.svc] || '{}')) || {}; } catch (err) { return {}; }
}

/** Время по Киеву «2026-11-12T10:30» → миллисекунды. Часовой пояс проекта может быть любым: считаем явно в Europe/Kiev. */
function kyivToMs_(text) {
  var m = String(text || '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/);
  if (!m) return 0;
  var want = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  var t = want - 2 * 3600 * 1000;
  for (var i = 0; i < 4; i++) { // подбираем момент, который в Киеве показывает нужные дату и время (учитывает летнее и зимнее время)
    var p = Utilities.formatDate(new Date(t), 'Europe/Kiev', 'yyyy-MM-dd-HH-mm').split('-');
    var shown = Date.UTC(+p[0], +p[1] - 1, +p[2], +p[3], +p[4]);
    if (shown === want) break;
    t += want - shown;
  }
  return t;
}

function kyivText_(ms) {
  return ms > 0 ? Utilities.formatDate(new Date(ms), 'Europe/Kiev', 'dd.MM.yyyy HH:mm') : '';
}

/** Отпечаток содержимого: «тільки мені» действует только для того текста, фото, кнопки и сегмента, которые проверяли. */
function mailHash_(m) {
  var s = [m.ua, m.ru, m.photo, m.btn.k, m.btn.v, m.seg.k, m.seg.v].join('\u0001');
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h) + ':' + s.length;
}

function mailFromRow_(row) {
  var svc = mailSvc_(row);
  return { id: String(row[ML.id]).trim(), status: String(row[ML.status]).trim() || ML_NEW, ua: String(row[ML.ua] || ''), ru: String(row[ML.ru] || ''),
    photo: String(row[ML.photo] || '').trim(), btn: svc.btn || { k: 'none', v: '' }, seg: svc.seg || { k: 'all', v: '' }, at: Number(svc.at) || 0, svc: svc,
    by: String(row[ML.by] || ''), sender: String(row[ML.sender] || ''),
    total: toNum_(row[ML.total]), sent: toNum_(row[ML.sent]), err: toNum_(row[ML.err]), blocked: toNum_(row[ML.blocked]), skipped: toNum_(row[ML.skipped]),
    clicks: toNum_(row[ML.clicks]), orders: toNum_(row[ML.orders]) };
}

function mailPublic_(m, row) {
  var d = row[ML.created];
  var isDate = Object.prototype.toString.call(d) === '[object Date]' && !isNaN(d.getTime());
  return { id: m.id, status: m.status, ua: m.ua, ru: m.ru, photo: m.photo, btn: m.btn, seg: m.seg, at: m.at ? kyivText_(m.at) : '',
    created: isDate ? Utilities.formatDate(d, 'Europe/Kiev', 'dd.MM.yyyy HH:mm') : '', by: m.by, sender: m.sender, tested: m.svc.test === mailHash_(m) ? 1 : 0,
    total: m.total, sent: m.sent, err: m.err, blocked: m.blocked, skipped: m.skipped, clicks: m.clicks, orders: m.orders };
}

function listMail_() {
  var rows = mailRows_();
  var list = rows.slice(-50).reverse().map(function (row) { return mailPublic_(mailFromRow_(row), row); });
  var st = readSettings_();
  return { ok: true, mails: list, every: Math.round(toNum_(st.mail_every_days)), trigger: mailTriggerOn_() ? 1 : 0 };
}

function mailTriggerOn_() {
  try { return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'mailJob'; }); } catch (err) { return false; }
}

function ensureMailTrigger_() {
  try {
    if (mailTriggerOn_()) return true;
    ScriptApp.newTrigger('mailJob').timeBased().everyMinutes(10).create();
    return true;
  } catch (err) {
    console.warn('mail trigger: ' + err);
    return false;
  }
}

/* ---- Получатели ---- */

/** Кто что покупал и когда: { uid: { last: мс последнего заказа, ids: {id:1}, cats: {код:1} } }. Тестовые и отменённые заказы не считаются. */
function mailBuyers_() {
  var out = {};
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (!sheet) return out;
  var all = sheet.getDataRange().getValues();
  if (all.length < 2) return out;
  var col = orderCols_(sheet, all[0]);
  if (col.uid < 0) return out;
  var catOf = {};
  try { JSON.parse(getCatalogJson_()).products.forEach(function (p) { catOf[p.id] = p.c; }); } catch (err) { /* без категорий */ }
  for (var r = 1; r < all.length; r++) {
    var row = all[r];
    var uid = String(row[col.uid]).trim();
    var status = cell_(row, col.status);
    if (!/^\d+$/.test(uid) || cell_(row, col.source).indexOf('test') >= 0 || status === 'скасовано' || status === 'немає в наявності') continue;
    var b = out[uid] || (out[uid] = { last: 0, ids: {}, cats: {} });
    var d = col.date >= 0 ? row[col.date] : '';
    if (Object.prototype.toString.call(d) === '[object Date]' && d.getTime() > b.last) b.last = d.getTime();
    try {
      (JSON.parse(cell_(row, col.svc) || '{}').i || []).forEach(function (it) {
        var id = String(it[0]);
        b.ids[id] = 1;
        if (catOf[id]) b.cats[catOf[id]] = 1;
      });
    } catch (err) { /* служебная ячейка испорчена */ }
  }
  return out;
}

/**
 * Клиенты, подходящие под сегмент. Возвращает { list: [{ uid, lang, row, mailId, mailAt }], cols }.
 * Отписавшиеся и заблокировавшие бота не попадают никогда.
 */
function mailAudience_(seg) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CLIENTS);
  if (!sheet || sheet.getLastRow() < 2) return { list: [], col: null, sheet: sheet };
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], CLIENT_COLS);
  if (col.id < 0) return { list: [], col: col, sheet: sheet };
  var k = seg && MAIL_SEGMENTS[seg.k] ? seg.k : 'all', v = String((seg && seg.v) || '').trim();
  var buyers = k === 'cat' || k === 'prod' || k === 'idle' ? mailBuyers_() : null;
  var set = null;
  if (k === 'wh') {
    set = {};
    whRows_(SHEET_WH_CLIENTS, WH_CLIENT_HEAD.length).forEach(function (row) { if (String(row[WC.status]).trim().toLowerCase() === WC_ON) set[String(row[WC.uid]).trim()] = 1; });
  } else if (k === 'sub') {
    set = {};
    var subs = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SUBS);
    if (subs && subs.getLastRow() > 1) {
      subs.getRange(2, 1, subs.getLastRow() - 1, SUB_HEADERS.length).getValues().forEach(function (row) {
        if (String(row[4]).trim() !== SUB_WAIT) return;
        if (!v || String(row[2]).trim().toUpperCase() === v.toUpperCase()) set[String(row[1]).trim()] = 1;
      });
    }
  }
  var now = Date.now(), list = [], seen = {};
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var uid = cell_(row, col.id);
    if (!/^\d+$/.test(uid) || seen[uid]) continue;
    seen[uid] = 1;
    if (cell_(row, col.unsub) || cell_(row, col.blocked)) continue;
    var b = buyers ? buyers[uid] : null;
    if (k === 'cat' && !(b && b.cats[v])) continue;
    if (k === 'prod' && !(b && b.ids[v.toUpperCase()])) continue;
    if (k === 'idle' && !(b && b.last > 0 && now - b.last >= MAIL_IDLE_DAYS * 24 * 3600 * 1000)) continue; // заказывали раньше, но не в последние 30 дней
    if (set && !set[uid]) continue;
    var at = col.mailAt >= 0 ? row[col.mailAt] : '';
    list.push({ uid: uid, lang: cell_(row, col.lang) === 'ru' ? 'ru' : 'ua', row: r + 1, mailId: cell_(row, col.mailId),
      mailAt: Object.prototype.toString.call(at) === '[object Date]' ? at.getTime() : 0 });
  }
  return { list: list, col: col, sheet: sheet };
}

/** Сколько человек получит рассылку сейчас и сколько пропустим из-за лимита частоты. */
function mailCount_(seg, mailId) {
  var every = Math.round(toNum_(readSettings_().mail_every_days)) * 24 * 3600 * 1000;
  var now = Date.now(), n = 0, skip = 0;
  mailAudience_(seg).list.forEach(function (c) {
    if (mailId && c.mailId === mailId) return; // уже получил эту рассылку
    if (every > 0 && c.mailAt > 0 && now - c.mailAt < every) skip++; else n++;
  });
  return { n: n, skip: skip };
}

/* ---- Черновик, проверка, запуск ---- */

function mailInput_(body) {
  var btnK = MAIL_BUTTONS[body.btn && body.btn.k] !== undefined ? String(body.btn.k) : 'none';
  var segK = MAIL_SEGMENTS[body.seg && body.seg.k] ? String(body.seg.k) : 'all';
  var m = { ua: multiline_(body.ua, 3500), ru: multiline_(body.ru, 3500), photo: clean_(body.photo, 200),
    btn: { k: btnK, v: btnK === 'prod' || btnK === 'cat' || btnK === 'rec' ? clean_(body.btn.v, 40).toUpperCase() : '' },
    seg: { k: segK, v: segK === 'cat' || segK === 'prod' || segK === 'sub' ? clean_(body.seg.v, 40).toUpperCase() : '' } };
  if (!m.ua && !m.ru) return { error: 'bad_form' };
  if (m.photo && Math.max(m.ua.length, m.ru.length) > 1000) return { error: 'too_long' }; // подпись к фото в Telegram — до 1024 знаков
  if (m.photo && !/^https:\/\//i.test(m.photo) && !/^[A-Za-z0-9_-]{20,200}$/.test(m.photo)) return { error: 'bad_photo' };
  if ((m.btn.k === 'prod' || m.btn.k === 'cat' || m.btn.k === 'rec') && !m.btn.v) return { error: 'bad_form' };
  if ((m.seg.k === 'cat' || m.seg.k === 'prod') && !m.seg.v) return { error: 'bad_form' };
  return { m: m };
}

function nextMailId_(rows) {
  var max = 0;
  rows.forEach(function (row) { var x = String(row[ML.id]).match(/^M-(\d+)$/); if (x) max = Math.max(max, parseInt(x[1], 10)); });
  var n = String(max + 1);
  while (n.length < 4) n = '0' + n;
  return 'M-' + n;
}

function mailSegText_(seg) { return MAIL_SEGMENTS[seg.k] + (seg.v ? ': ' + seg.v : ''); }
function mailBtnText_(btn) { return btn.k === 'none' ? '' : MAIL_BUTTONS[btn.k] + (btn.v ? ': ' + btn.v : ''); }

/** Находит рассылку. Возвращает { rows, r, m } или null. */
function findMail_(id) {
  var rows = mailRows_();
  for (var r = rows.length - 1; r >= 0; r--) if (String(rows[r][ML.id]).trim() === id) return { rows: rows, r: r, m: mailFromRow_(rows[r]) };
  return null;
}

function writeMailSvc_(sheet, r, svc) { sheet.getRange(r + 2, ML.svc + 1).setValue(JSON.stringify(svc)); }

/** Создать черновик или изменить его. Менять можно только рассылку, которая ещё не запущена. */
function saveMail_(body) {
  var inp = mailInput_(body);
  if (inp.error) return { ok: false, error: inp.error };
  var m = inp.m;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = ensureMailSheet_();
    var id = String(body.id || '').trim();
    if (id) {
      var f = findMail_(id);
      if (!f) return { ok: false, error: 'not_found' };
      if (f.m.status !== ML_NEW) return { ok: false, error: 'locked' };
      var svc = f.m.svc;
      svc.btn = m.btn; svc.seg = m.seg; // отметка «проверено на себе» остаётся, только если содержимое не изменилось (сверяется по отпечатку)
      sheet.getRange(f.r + 2, ML.seg + 1, 1, 5).setValues([[mailSegText_(m.seg), safeCell_(m.ua), safeCell_(m.ru), safeCell_(m.photo), mailBtnText_(m.btn)]]);
      writeMailSvc_(sheet, f.r, svc);
    } else {
      id = nextMailId_(mailRows_());
      var row = [];
      for (var i = 0; i < MAIL_HEAD.length; i++) row.push('');
      row[ML.id] = id; row[ML.created] = new Date(); row[ML.by] = safeCell_(clean_(actor_ ? actor_.name : '', 80)); row[ML.status] = ML_NEW;
      row[ML.seg] = mailSegText_(m.seg); row[ML.ua] = safeCell_(m.ua); row[ML.ru] = safeCell_(m.ru); row[ML.photo] = safeCell_(m.photo); row[ML.btn] = mailBtnText_(m.btn);
      row[ML.svc] = JSON.stringify({ btn: m.btn, seg: m.seg });
      sheet.appendRow(row);
      sheet.getRange(sheet.getLastRow(), ML.created + 1).setNumberFormat('dd.MM.yyyy HH:mm');
      logAction_('Розсилка: створено', id, '', mailSegText_(m.seg));
    }
    SpreadsheetApp.flush();
    var saved = findMail_(id);
    var count = mailCount_(saved.m.seg, id);
    return { ok: true, mail: mailPublic_(saved.m, saved.rows[saved.r]), n: count.n, skip: count.skip };
  } finally {
    lock.releaseLock();
  }
}

/** Клавиатура сообщения рассылки: кнопка действия (если есть) и «Не надсилати мені розсилки». */
function mailKeyboard_(m, ru, webapp) {
  var kb = [];
  if (m.btn.k !== 'none' && /^https:\/\//.test(webapp || '')) {
    var q = 'm=' + encodeURIComponent(m.id);
    if (m.btn.k === 'prod') q += '&p=' + encodeURIComponent(m.btn.v);
    if (m.btn.k === 'cat') q += '&cat=' + encodeURIComponent(m.btn.v);
    if (m.btn.k === 'rec') q += '&rec=' + encodeURIComponent(m.btn.v);
    var label = m.btn.k === 'prod' ? (ru ? '🛒 Открыть товар' : '🛒 Відкрити товар') : m.btn.k === 'cat' ? (ru ? '🛒 Открыть категорию' : '🛒 Відкрити категорію')
      : m.btn.k === 'rec' ? (ru ? '📖 Открыть рецепт' : '📖 Відкрити рецепт')
      : (ru ? '🛒 Открыть магазин' : '🛒 Відкрити магазин');
    kb.push([{ text: label, web_app: { url: appUrl_(webapp, q) } }]);
  }
  kb.push([{ text: ru ? 'Не присылать мне рассылки' : 'Не надсилати мені розсилки', callback_data: 'mu' }]);
  return { inline_keyboard: kb };
}

/** Одно сообщение рассылки одному человеку на его языке; пустой текст на его языке — берётся второй язык. */
function mailSendOne_(token, m, chatId, lang, webapp) {
  var ru = lang === 'ru';
  var text = (ru ? m.ru : m.ua) || m.ua || m.ru;
  var markup = mailKeyboard_(m, ru, webapp);
  return m.photo
    ? tg_(token, 'sendPhoto', { chat_id: chatId, photo: m.photo, caption: text.slice(0, 1024), reply_markup: markup })
    : tg_(token, 'sendMessage', { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true, reply_markup: markup });
}

/** «Надіслати тільки мені»: обязательный шаг. Автор получает оба языка, как их увидят клиенты. */
function testMail_(id, me, token) {
  var f = findMail_(id);
  if (!f) return { ok: false, error: 'not_found' };
  if (f.m.status !== ML_NEW) return { ok: false, error: 'locked' };
  var webapp = scriptProps_().getProperty('WEBAPP_URL');
  var langs = [];
  if (f.m.ua) langs.push('ua');
  if (f.m.ru && f.m.ru !== f.m.ua) langs.push('ru');
  var okAll = true, why = '';
  langs.forEach(function (lang) {
    var res = mailSendOne_(token, f.m, me.id, lang, webapp);
    if (!res.ok) { okAll = false; why = String(res.description || ''); }
  });
  if (!okAll) return { ok: false, error: 'send_failed', why: clean_(why, 200) }; // например, неверный код фото
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var again = findMail_(id);
    if (!again || again.m.status !== ML_NEW) return { ok: false, error: 'locked' };
    var svc = again.m.svc;
    svc.test = mailHash_(again.m);
    writeMailSvc_(ensureMailSheet_(), again.r, svc);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  var count = mailCount_(f.m.seg, id);
  return { ok: true, n: count.n, skip: count.skip, sent: langs.length };
}

/**
 * Запуск: сразу (at пусто) или в назначенное время по Киеву. Без шага «тільки мені» для этого же содержимого — отказ.
 * Сам запуск только ставит рассылку в очередь; сообщения отправляет mailJob.
 */
function startMail_(id, atText, token) {
  var out;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var f = findMail_(id);
    if (!f) return { ok: false, error: 'not_found' };
    if (f.m.status !== ML_NEW) return { ok: false, error: 'locked' };
    if (f.m.svc.test !== mailHash_(f.m)) return { ok: false, error: 'need_test' };
    var at = 0;
    if (atText) {
      at = kyivToMs_(atText);
      if (!(at > Date.now() + 60 * 1000) || at > Date.now() + 60 * 24 * 3600 * 1000) return { ok: false, error: 'bad_time' };
    }
    var count = mailCount_(f.m.seg, id);
    if (!count.n) return { ok: false, error: 'no_recipients', skip: count.skip };
    var sheet = ensureMailSheet_();
    var svc = f.m.svc;
    svc.at = at || Date.now();
    var who = safeCell_(clean_(actor_ ? actor_.name : '', 80));
    sheet.getRange(f.r + 2, ML.status + 1).setValue(ML_PLAN);
    sheet.getRange(f.r + 2, ML.at + 1, 1, 7).setValues([[kyivText_(svc.at), who, count.n, 0, 0, 0, count.skip]]);
    writeMailSvc_(sheet, f.r, svc);
    SpreadsheetApp.flush();
    logAction_(at ? 'Розсилка: заплановано' : 'Розсилка: надіслано', id, mailSegText_(f.m.seg), 'отримувачів: ' + count.n + (at ? ' · ' + kyivText_(at) + ' (Київ)' : ''));
    out = { ok: true, n: count.n, skip: count.skip, at: at ? kyivText_(at) : '', trigger: ensureMailTrigger_() ? 1 : 0 };
  } finally {
    lock.releaseLock();
  }
  if (!atText) { // «надіслати зараз»: первая порция уходит сразу, остальное — по триггеру
    try { mailRun_(token, 25, 15000); } catch (err) { console.error('mail first batch: ' + safeErr_(err, true)); }
  }
  var fresh = findMail_(id);
  if (fresh) out.mail = mailPublic_(fresh.m, fresh.rows[fresh.r]);
  return out;
}

/** Отмена: до старта — рассылка не уйдёт; во время отправки — остановится, уже отправленное не вернуть. */
function cancelMail_(id) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var f = findMail_(id);
    if (!f) return { ok: false, error: 'not_found' };
    if (f.m.status !== ML_PLAN && f.m.status !== ML_RUN) return { ok: false, error: 'locked' };
    ensureMailSheet_().getRange(f.r + 2, ML.status + 1).setValue(ML_STOP);
    SpreadsheetApp.flush();
    logAction_('Розсилка: скасовано', id, f.m.status, ML_STOP + (f.m.sent ? ' · уже надіслано: ' + f.m.sent : ''));
    var again = findMail_(id);
    return { ok: true, mail: mailPublic_(again.m, again.rows[again.r]) };
  } finally {
    lock.releaseLock();
  }
}

/* ---- Отправка порциями ---- */

/** Триггер раз в 10 минут: отправляет очередную порцию и считает итоги завершённых рассылок. */
function mailJob() {
  var token = scriptProps_().getProperty('BOT_TOKEN');
  if (!token) return;
  try { if (typeof orderQueueSweep_ === 'function') orderQueueSweep_(); } catch (err) { console.error('mailJob order queue: ' + safeErr_(err)); } // Stage9b5.gs: страховка очереди сообщений о заказах раз в 10 минут
  try { mailRun_(token, MAIL_BATCH, MAIL_RUN_MS); } catch (err) { console.error('mailJob: ' + safeErr_(err, true)); }
  try { mailFreezeStats_(); } catch (err) { console.error('mail stats: ' + safeErr_(err, true)); }
}

/**
 * Одна порция: не больше limit сообщений и не дольше maxMs. Возвращает число отправленных.
 * Два запуска одновременно не работают (блокировка). Отметка получателю ставится до отправки: при обрыве он не получит дубль.
 */
function mailRun_(token, limit, maxMs) {
  var started = Date.now(), done = 0;
  // Общую блокировку скрипта на время отправки не держим: иначе заказы ждали бы минутами. Вместо неё — флажок в кэше:
  // под короткой блокировкой проверяем, что другая порция не идёт, и ставим флажок на время работы.
  var cache = CacheService.getScriptCache();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;
  try {
    if (cache.get('mail_run')) return 0;
    cache.put('mail_run', '1', Math.ceil(maxMs / 1000) + 90);
  } finally {
    lock.releaseLock();
  }
  try {
    var rows = mailRows_();
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_MAIL);
    var webapp = scriptProps_().getProperty('WEBAPP_URL');
    var every = Math.round(toNum_(readSettings_().mail_every_days)) * 24 * 3600 * 1000;
    for (var r = 0; r < rows.length && done < limit; r++) {
      var m = mailFromRow_(rows[r]);
      if (m.status !== ML_RUN && !(m.status === ML_PLAN && m.at > 0 && m.at <= Date.now())) continue;
      if (m.svc.wait && m.svc.wait > Date.now()) continue; // Telegram попросил подождать
      if (m.status === ML_PLAN) { m.status = ML_RUN; sheet.getRange(r + 2, ML.status + 1).setValue(ML_RUN); SpreadsheetApp.flush(); }
      var aud = mailAudience_(m.seg);
      var col = aud.col;
      if (col && col.mailId < 0) { col.mailId = aud.sheet.getLastColumn(); aud.sheet.getRange(1, col.mailId + 1).setValue('Остання розсилка').setFontWeight('bold'); }
      if (col && col.mailAt < 0) { col.mailAt = aud.sheet.getLastColumn(); aud.sheet.getRange(1, col.mailAt + 1).setValue('Дата останньої розсилки').setFontWeight('bold'); }
      var sent = m.sent, err = m.err, blocked = m.blocked, left = 0, stop = false;
      for (var i = 0; i < aud.list.length; i++) {
        var c = aud.list[i];
        if (c.mailId === m.id) continue;                                            // эту рассылку он уже получил (или отметка поставлена перед отправкой)
        if (every > 0 && c.mailAt > 0 && Date.now() - c.mailAt < every) continue;    // лимит частоты: недавно получал другую рассылку
        if (stop || done >= limit || Date.now() - started > maxMs) { left++; continue; }
        // Отметка — до отправки и сразу в таблицу: если запуск оборвётся, второго сообщения человек не получит.
        aud.sheet.getRange(c.row, col.mailId + 1).setValue(m.id);
        aud.sheet.getRange(c.row, col.mailAt + 1).setValue(new Date());
        SpreadsheetApp.flush();
        var res = mailSendOne_(token, m, c.uid, c.lang, webapp);
        if (!res.ok && res.error_code === 429) { // лимит Telegram: ждём, сколько он просит
          var wait = Number(res.parameters && res.parameters.retry_after) || 5;
          if (wait <= 20) { Utilities.sleep(wait * 1000); res = mailSendOne_(token, m, c.uid, c.lang, webapp); }
          if (!res.ok && res.error_code === 429) { // всё ещё нельзя — снимаем отметку и продолжим в следующий запуск
            aud.sheet.getRange(c.row, col.mailId + 1).setValue(c.mailId);
            aud.sheet.getRange(c.row, col.mailAt + 1).setValue(c.mailAt ? new Date(c.mailAt) : '');
            m.svc.wait = Date.now() + Math.min(wait, 600) * 1000;
            stop = true; left++;
            continue;
          }
        }
        done++;
        if (res.ok) sent++;
        else if (res.error_code === 403) blocked++; // «Заблокував бота» в листе «Клієнти» ставит tg_
        else err++;
        Utilities.sleep(MAIL_PAUSE_MS);
      }
      if (!stop) delete m.svc.wait;
      var finished = left === 0;
      if (finished) m.svc.end = Date.now();
      sheet.getRange(r + 2, ML.sent + 1, 1, 3).setValues([[sent, err, blocked]]);
      if (finished) sheet.getRange(r + 2, ML.status + 1).setValue(ML_DONE);
      writeMailSvc_(sheet, r, m.svc);
      SpreadsheetApp.flush();
      if (finished) { var keep = actor_; actor_ = null; logAction_('Розсилка: завершено', m.id, '', 'надіслано: ' + sent + ', помилок: ' + err + ', блокувань: ' + blocked); actor_ = keep; }
    }
  } finally {
    cache.remove('mail_run');
  }
  return done;
}

/** Итоги рассылки: кто нажал кнопку (событие mail в листе «Події») и кто заказал в течение 3 дней. Считаются на момент запроса. */
function mailStats_(m) {
  var clicks = {}, orders = 0;
  var ev = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EVENTS);
  if (ev && ev.getLastRow() > 1) {
    ev.getRange(2, 1, ev.getLastRow() - 1, EVENT_HEADERS.length).getValues().forEach(function (row) {
      if (String(row[3]) === 'mail' && String(row[4]).trim() === m.id) clicks[String(row[1])] = 1;
    });
  }
  var got = {};
  mailAudience_({ k: 'all' }).list.forEach(function (c) { if (c.mailId === m.id && c.mailAt > 0) got[c.uid] = c.mailAt; });
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if (sheet && Object.keys(got).length) {
    var all = sheet.getDataRange().getValues();
    var col = orderCols_(sheet, all[0]);
    var counted = {};
    for (var r = 1; r < all.length; r++) {
      var uid = String(all[r][col.uid]).trim();
      var d = col.date >= 0 ? all[r][col.date] : '';
      if (!got[uid] || counted[uid] || Object.prototype.toString.call(d) !== '[object Date]' || cell_(all[r], col.source).indexOf('test') >= 0) continue;
      var dt = d.getTime() - got[uid];
      if (dt >= 0 && dt <= MAIL_ORDER_DAYS * 24 * 3600 * 1000) { counted[uid] = 1; orders++; }
    }
  }
  return { clicks: Object.keys(clicks).length, orders: orders };
}

/** Через 3 дня после завершения итоги записываются в лист «Розсилки» насовсем (позже отметки у клиентов займёт следующая рассылка). */
function mailFreezeStats_() {
  var rows = mailRows_();
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_MAIL);
  rows.forEach(function (row, r) {
    var m = mailFromRow_(row);
    if (m.status !== ML_DONE || m.svc.fz || !(m.svc.end > 0)) return;
    var s = mailStats_(m);
    sheet.getRange(r + 2, ML.clicks + 1, 1, 2).setValues([[s.clicks, s.orders]]);
    if (Date.now() - m.svc.end > MAIL_ORDER_DAYS * 24 * 3600 * 1000) { m.svc.fz = 1; writeMailSvc_(sheet, r, m.svc); }
  });
}

/** «Не надсилати мені розсилки»: действует сразу. Сообщения о заказах приходят как раньше. */
function mailUnsubscribe_(uid) {
  uid = String(uid);
  if (!/^\d+$/.test(uid)) return false;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = ensureClientsSheet_();
    var values = sheet.getDataRange().getValues();
    var col = mapHeaders_(values[0], CLIENT_COLS);
    if (col.id < 0 || col.unsub < 0) return false;
    for (var r = 1; r < values.length; r++) {
      if (cell_(values[r], col.id) !== uid) continue;
      sheet.getRange(r + 1, col.unsub + 1).setValue('так');
      return true;
    }
    var row = [];
    for (var b = 0; b < sheet.getLastColumn(); b++) row.push('');
    row[col.id] = '\'' + uid; row[col.unsub] = 'так';
    if (col.first >= 0) row[col.first] = new Date();
    sheet.appendRow(row);
    return true;
  } finally {
    lock.releaseLock();
  }
}

/* ======================================================================== */
/* ЭТАП 8, волна 2в · В1: «Як їсти» и рецепты                                */
/* ======================================================================== */
/*
 * Тексты «Як їсти» и рецептов пишет владелец в таблице. Сервер ничего не придумывает: свойств товара и пользы
 * для здоровья в коде нет. Нет листа «Рецепти» или показываемых рецептов — на витрине ничего не появляется.
 */

var SHEET_RECIPES = 'Рецепти';
var RECIPE_HEAD = ['ID', 'Назва (UA)', 'Название (RU)', 'Фото', 'Текст (UA)', 'Текст (RU)', 'Товари', 'Показувати'];
var RECIPE_COLS = { id: ['id'], ua: ['назва (ua)', 'назва'], ru: ['название (ru)', 'название'], photo: ['фото'], textUa: ['текст (ua)', 'текст'],
  textRu: ['текст (ru)'], items: ['товари', 'товары', 'інгредієнти'], show: ['показувати', 'показывать'] };
var MAX_RECIPES = 40;

/** «До чаю, Перекус; до чаю» → ['до чаю', 'перекус']: теги через запятую, в нижнем регистре, без повторов. */
function tagList_(text) {
  var out = [];
  String(text === null || text === undefined ? '' : text).toLowerCase().split(/[,;\n]+/).forEach(function (s) {
    s = s.replace(/\s+/g, ' ').trim().slice(0, 30);
    if (s && out.indexOf(s) < 0 && out.length < 12) out.push(s);
  });
  return out;
}

/** Рецепты для витрины: только строки с «Показувати» = так. Фото на витрине — только ссылка https; код file_id годится лишь для рассылки. */
function readRecipes_(ss) {
  var sheet = (ss || SpreadsheetApp.getActiveSpreadsheet()).getSheetByName(SHEET_RECIPES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], RECIPE_COLS);
  if (col.id < 0 || col.ua < 0) return [];
  var out = [], seen = {};
  for (var r = 1; r < values.length && out.length < MAX_RECIPES; r++) {
    var row = values[r];
    var id = cell_(row, col.id).toUpperCase().replace(/[^A-ZА-ЯІЇЄҐ0-9_-]/g, '').slice(0, 20);
    var ua = cell_(row, col.ua);
    if (!id || !ua || seen[id] || !isYes_(cell_(row, col.show))) continue;
    seen[id] = true;
    var rec = { id: id, ua: ua.slice(0, 120) };
    var ru = cell_(row, col.ru);
    if (ru && ru !== ua) rec.ru = ru.slice(0, 120);
    var tUa = cell_(row, col.textUa), tRu = cell_(row, col.textRu);
    if (tUa) rec.tUa = tUa.slice(0, 3000);
    if (tRu && tRu !== tUa) rec.tRu = tRu.slice(0, 3000);
    var photo = cell_(row, col.photo);
    if (/^https:\/\//i.test(photo)) rec.img = normalizePhoto_(photo);
    else if (/^[A-Za-z0-9_-]{20,200}$/.test(photo)) rec.fid = 1; // есть код фото для рассылки; сам код наружу не отдаётся
    var items = idList_(cell_(row, col.items), 20);
    if (items.length) rec.items = items;
    out.push(rec);
  }
  return out;
}

/** Фото рецепта для шаблона рассылки (ссылка или file_id) — только админу с правом «Розсилка». */
function recipePhoto_(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_RECIPES);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, photo: '' };
  var values = sheet.getDataRange().getValues();
  var col = mapHeaders_(values[0], RECIPE_COLS);
  for (var r = 1; r < values.length; r++) {
    if (cell_(values[r], col.id).toUpperCase() !== String(id || '').toUpperCase()) continue;
    var photo = cell_(values[r], col.photo);
    return { ok: true, photo: /^https:\/\//i.test(photo) || /^[A-Za-z0-9_-]{20,200}$/.test(photo) ? photo : '' };
  }
  return { ok: true, photo: '' };
}

/** Меню PAMIR → «Етап 8.4: створити лист «Рецепти» і колонки». Создаёт только пустой лист с заголовками: тексты пишет владелец. */
function setupWave2c() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];
  if (!ss.getSheetByName(SHEET_RECIPES)) {
    var sheet = ss.insertSheet(SHEET_RECIPES);
    sheet.getRange(1, 1, 1, RECIPE_HEAD.length).setValues([RECIPE_HEAD]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    done.push('лист «' + SHEET_RECIPES + '» (порожній: рецепти вписуєте самі)');
  }
  var products = ss.getSheetByName(SHEET_PRODUCTS);
  if (products) {
    var pcol = mapHeaders_(headRow_(products), PRODUCT_COLS);
    [['howUa', 'Як їсти (UA)'], ['howRu', 'Как есть (RU)'], ['tags', 'Теги']].forEach(function (c) {
      if (pcol[c[0]] >= 0) return;
      products.getRange(1, products.getLastColumn() + 1).setValue(c[1]).setFontWeight('bold');
      done.push('колонка «' + c[1] + '» у «Товари»');
    });
  }
  clearCatalogCache_();
  var text = done.length ? 'Готово, створено:\n• ' + done.join('\n• ') : 'Усе вже створено раніше, нічого не змінено.';
  console.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (err) { /* запуск из редактора */ }
  return done;
}

/* ======================================================================== */
/* ЭТАП 8, волна 2в · В3: «Пригости друга»                                   */
/* ======================================================================== */
/*
 * Выключено по умолчанию (referral_on = 0). Денежных бонусов нет: только пробник, текст которого задаёт владелец.
 * Новый клиент, пришедший по ссылке ?startapp=ref_<id>, получает пробник к первому заказу от referral_min_order;
 * пригласивший — такой же пробник к своему следующему заказу. Один новый клиент засчитывается один раз,
 * самоприглашение не работает. Учёт — лист «Запрошення», всё пишется в «Журнал».
 */

var SHEET_INVITES = 'Запрошення';
var INVITE_HEAD = ['Дата', 'Хто запросив (id)', 'Кого запросили (id)', 'Замовлення запрошеного', 'Пробник', 'Замовлення запросившого (пробник видано)'];
var IV = { date: 0, by: 1, who: 2, order: 3, gift: 4, byOrder: 5 };

/**
 * Пробники к этому заказу. Вызывается под блокировкой заказа, когда у заказа уже есть номер.
 * Возвращает [{ ua, ru }] — так же, как остальные подарки.
 */
function referralGifts_(ref, o, refId, ordersSheet, col) {
  var out = [];
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_INVITES);
    var rows = sheet && sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, INVITE_HEAD.length).getValues() : [];
    refId = String(refId || '').trim();
    // 1. Новый клиент пришёл по ссылке друга: первый заказ от минимальной суммы.
    if (/^\d{5,15}$/.test(refId) && refId !== o.uid && o.total >= ref.min &&
        !rows.some(function (row) { return String(row[IV.who]).trim() === o.uid; }) && !hadOrders_(ordersSheet, col, o.uid)) {
      if (!sheet) {
        sheet = ss.insertSheet(SHEET_INVITES);
        sheet.getRange(1, 1, 1, INVITE_HEAD.length).setValues([INVITE_HEAD]).setFontWeight('bold');
        sheet.setFrozenRows(1);
      }
      sheet.appendRow([new Date(), '\'' + refId, '\'' + o.uid, o.num, safeCell_(ref.gift.ua), '']);
      sheet.getRange(sheet.getLastRow(), IV.date + 1).setNumberFormat('dd.MM.yyyy HH:mm');
      out.push({ ua: 'Пробник за запрошенням друга: ' + ref.gift.ua, ru: 'Пробник по приглашению друга: ' + ref.gift.ru });
      logAction_('Запрошення: зараховано', 'клієнт ' + o.uid + ', замовлення ' + o.num, 'запросив ' + refId, ref.gift.ua);
    }
    // 2. Этот клиент сам кого-то пригласил, и пробник ему ещё не выдавали: один пробник на один заказ.
    for (var r = 0; r < rows.length; r++) {
      if (String(rows[r][IV.by]).trim() !== o.uid || String(rows[r][IV.byOrder]).trim()) continue;
      sheet.getRange(r + 2, IV.byOrder + 1).setValue(o.num);
      out.push({ ua: 'Пробник за запрошеного друга: ' + ref.gift.ua, ru: 'Пробник за приглашённого друга: ' + ref.gift.ru });
      logAction_('Запрошення: пробник запросившому', 'клієнт ' + o.uid + ', замовлення ' + o.num, 'запрошений ' + String(rows[r][IV.who]).trim(), ref.gift.ua);
      break;
    }
  } catch (err) {
    console.error('referral: ' + safeErr_(err, true)); // сбой здесь заказ не отменяет
  }
  return out;
}

/** Были ли у клиента заказы раньше (любые, кроме тестовых). «Первый заказ» — это когда не было ни одного. */
function hadOrders_(sheet, col, uid) {
  if (col.uid < 0 || sheet.getLastRow() < 2) return false;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  return values.some(function (row) { return String(row[col.uid]).trim() === String(uid) && cell_(row, col.source).indexOf('test') < 0; });
}
