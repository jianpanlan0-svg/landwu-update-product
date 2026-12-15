const fs = require('fs');
const path = require('path');

const RUNTIME_DIR = process.env.LANDWU_RUNTIME_DIR || (process.pkg ? path.dirname(process.execPath) : __dirname);
const AUTH_FILE = path.join(RUNTIME_DIR, 'auth-state-v1.json');
const REQUEST_RETRY_COUNT = 1;
const REQUEST_RETRY_DELAY_MS = 1200;
// 成品汇出（singleExport）单独的重试策略：
// 仅针对 504/502/503/408 与网络断连/超时触发「后端状态确认 + 重试」；
// 401/业务报错（code !== 1）立即失败，不轮询、不重试。
const EXPORT_RETRY_DELAYS_MS = [15000, 30000];
const EXPORT_CONFIRM_INTERVAL_MS = 15000;
const EXPORT_CONFIRM_IDLE_TIMEOUT_MS = 120000;
const EXPORT_CONFIRM_MAX_TIMEOUT_MS = 600000;
const STOP_POLL_SLICE_MS = 1000;

function parseArgs(argv) {
  const args = {
    tag: '',
    shopName: '',
    templateName: '',
    skc: '',
    reportFile: '',
  };
  for (const arg of argv) {
    if (arg.startsWith('--tag=')) args.tag = arg.slice('--tag='.length);
    else if (arg.startsWith('--shop-name=')) args.shopName = arg.slice('--shop-name='.length);
    else if (arg.startsWith('--template-name=')) args.templateName = arg.slice('--template-name='.length);
    else if (arg.startsWith('--skc=')) args.skc = arg.slice('--skc='.length);
    else if (arg.startsWith('--report-file=')) args.reportFile = arg.slice('--report-file='.length);
  }
  return args;
}

function log(message, extra) {
  if (typeof extra === 'undefined') {
    console.log(`[STEP3-API] ${message}`);
    return;
  }
  console.log(`[STEP3-API] ${message}`, extra);
}

function loadAuth() {
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error('未找到 auth-state-v1.json，请先同步登录态');
  }
  const auth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  if (!auth.token || !auth.factoryId) {
    throw new Error('登录态无效，请先重新同步');
  }
  if (!auth.masterFactoryId) {
    auth.masterFactoryId = `6${auth.factoryId}`;
  }
  return auth;
}

function loadReport(reportFile) {
  if (!reportFile || !fs.existsSync(reportFile)) {
    return { successes: [], failures: [], summary: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  } catch {
    return { successes: [], failures: [], summary: {} };
  }
}

function saveReport(reportFile, data) {
  if (!reportFile) return;
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, JSON.stringify(data, null, 2), 'utf8');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isStopRequested() {
  return Boolean(globalThis.__LANDWU_STOP_REQUESTED__);
}

function createStoppedError(stage = '') {
  const err = new Error(stage ? `任务已停止（${stage}）` : '任务已停止');
  err.isStopped = true;
  return err;
}

function throwIfStopped(stage = '') {
  if (isStopRequested()) {
    throw createStoppedError(stage);
  }
}

async function sleepInterruptible(ms, stage = '', sleepFn = sleep) {
  let remaining = Math.max(0, Number(ms) || 0);
  while (remaining > 0) {
    throwIfStopped(stage);
    const slice = Math.min(STOP_POLL_SLICE_MS, remaining);
    await sleepFn(slice);
    remaining -= slice;
  }
  throwIfStopped(stage);
}

function safeUrl(url) {
  return String(url || '').replace(/([?&]api_token=)[^&]+/gi, '$1***');
}

function compactPreview(text, maxLength = 220) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function buildHeaders(auth, referer = 'https://user.landwu.com/#/Producet/temu', includeCookie = true) {
  const headers = {
    'content-type': 'application/json;charset=UTF-8',
    authorization: `Bearer ${auth.token}`,
    'x-csrf-token': `Bearer ${auth.token}`,
    'm-master-factory-id': `factory:${auth.masterFactoryId}`,
    lange: 'zh',
    origin: 'https://user.landwu.com',
    referer,
    accept: '*/*',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  };
  if (includeCookie && auth.session) {
    headers.cookie = auth.session;
  }
  return headers;
}

async function parseJsonResponse(response, url) {
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    const err = new Error(`${safeUrl(url)} 返回非 JSON，HTTP ${response.status}: ${compactPreview(text)}`);
    err.status = response.status;
    err.isNonJson = true;
    throw err;
  }
  if (!response.ok || json.code !== 1) {
    const err = new Error(`${safeUrl(url)} 请求失败，HTTP ${response.status}: ${compactPreview(JSON.stringify(json))}`);
    err.status = response.status;
    err.apiCode = json.code;
    throw err;
  }
  return json;
}

async function requestJson(url, body, auth, options = {}) {
  const retryCount = Number.isFinite(options.retryCount) ? Number(options.retryCount) : REQUEST_RETRY_COUNT;
  let lastError = null;
  for (let attempt = 1; attempt <= retryCount + 1; attempt += 1) {
    throwIfStopped('等待发起接口请求');
    try {
      const response = await fetch(url, {
        method: options.method || 'POST',
        headers: buildHeaders(auth, options.referer, options.includeCookie !== false),
        body: JSON.stringify({
          ...body,
          lange: 'zh',
          api_token: auth.token,
        }),
      });
      return await parseJsonResponse(response, url);
    } catch (error) {
      if (error && error.isStopped) throw error;
      lastError = error;
      if (attempt > retryCount) break;
      log(`第三步接口失败，${REQUEST_RETRY_DELAY_MS}ms 后自动重试 1 次`, {
        url: safeUrl(url),
        error: error.message || String(error),
      });
      await sleepInterruptible(REQUEST_RETRY_DELAY_MS, '等待接口重试');
    }
  }
  throw lastError;
}

function parseJsonField(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function buildSkcByShop(shopName) {
  const match = String(shopName || '').match(/^(\d*)TEMU(.+)$/i);
  if (!match) {
    const cleaned = String(shopName || '')
      .replace(/TEMU/gi, '')
      .replace(/[\u4e00-\u9fa5]/g, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 4);
    if (!cleaned) {
      throw new Error(`无法根据店铺名生成SKC，请手动填写: ${shopName}`);
    }
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${cleaned}${y}${m}${d}`;
  }
  const prefix = match[1] || '';
  const suffix = match[2] || '';
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${prefix}TE${suffix}${y}${m}${d}`;
}

function normalizeTemplateName(value) {
  return String(value || '')
    .replace(/\(单品刊登\)/g, '')
    .replace(/\s+/g, '')
    .trim();
}

async function getProductListByTag(tag, auth) {
  const allItems = [];
  const limit = 200;
  let page = 1;

  while (true) {
    const json = await requestJson('https://usersource.landwu.com/api/product/productList', {
      plat_id: 18,
      page,
      limit,
      user_id: '',
      shop_id: '',
      is_export: '',
      design_product_id: '',
      createtime: '',
      title: '',
      id: '',
      label: tag,
      has_order: '',
      photo_id: '',
    }, auth, { referer: 'https://user.landwu.com/#/Producet/temu', includeCookie: false });
    const items = json.data?.data || [];
    allItems.push(...items);
    if (items.length < limit) break;
    page += 1;
  }

  return allItems;
}

async function getShopList(auth) {
  const json = await requestJson('https://user.landwu.com/api/shop/index', {
    limit: 1000,
    plat_id: 18,
  }, auth);
  return json.data?.data || [];
}

async function getTemplateList(shopId, auth) {
  const json = await requestJson('https://user.landwu.com/api/teMu/getTemplateList', {
    shop_id: shopId,
    limit: 1000,
  }, auth);
  return json.data?.data || [];
}

async function getTemplateRecord(templateId, auth) {
  const json = await requestJson('https://user.landwu.com/api/teMu/tplRecord/detail', {
    template_id: templateId,
  }, auth);
  return json.data || {};
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildPackagingList(templateItem, skc) {
  const rawList = parseJsonField(templateItem.packaging_list, []);
  return rawList.map((item) => ({
    ...item,
    skc,
  }));
}

function buildPayload({ products, shop, templateItem, templateRecord, skc }) {
  const firstProduct = products[0];
  const sizeSelect = parseJsonField(templateRecord.size_select, []);
  const colorSelect = parseJsonField(templateRecord.color_select, []);
  const btPrice = parseJsonField(templateRecord.bt_price, []);
  const sizeJson = parseJsonField(templateRecord.size_json, { size_table: [] });
  const nonModelDatasource = parseJsonField(templateRecord.non_model_datasource, []);
  const packagingList = buildPackagingList(templateItem, skc);

  return {
    shop_id: shop.id,
    template_id: templateItem.id,
    sell_type: Number(templateItem.sell_type || templateRecord.sell_type || 1),
    group_size_tab_id: templateRecord.group_size_tab_id || '',
    businessId: templateRecord.businessId || '',
    sizecharts: templateRecord.sizecharts || '',
    product_id: products.map((item) => item.id).join(','),
    bt_price: btPrice,
    design_product_id: firstProduct.design_product_id,
    is_group_template: Number(firstProduct.is_group_template ?? -1),
    inputMaxSpecNum: Number(templateRecord.inputMaxSpecNum || 2),
    size_json: sizeJson,
    model_data: templateRecord.model_data || '',
    model_data_size: templateRecord.model_data_size || '',
    size_select: sizeSelect,
    color_select: colorSelect,
    packaging_list: packagingList,
    save_export: 1,
    catType: String(templateItem.catType || templateRecord.catType || '0'),
    non_model_datasource: nonModelDatasource,
  };
}

async function saveTemplateRecord(payload, auth) {
  return requestJson('https://user.landwu.com/api/teMu/tplRecord/add', payload, auth);
}

async function exportTemu(payload, auth) {
  return requestJson('https://usersource.landwu.com/api/teMu/singleExport', payload, auth, {
    referer: 'https://user.landwu.com/#/Producet/temu',
    includeCookie: true,
    retryCount: 0,
  });
}

function normalizeShopName(value) {
  return String(value || '').replace(/\s+/g, '');
}

// product_export_shop_name 为多店铺英文逗号拼接，按逗号拆开精确匹配，防止子串误判（如 TEMU01 误命中 2TEMU01）。
function hasExportedShop(rawShopNames, targetShopName) {
  const target = normalizeShopName(targetShopName);
  if (!target) return true;
  const raw = String(rawShopNames || '');
  if (!raw.trim()) return false;
  if (target.includes(',')) {
    return normalizeShopName(raw).includes(target);
  }
  const parts = raw
    .split(',')
    .map((part) => normalizeShopName(part))
    .filter(Boolean);
  return parts.includes(target);
}

// 提交前记下每个产品的旧状态，用于 504 后对比变化，避免依赖本机与服务器时钟同步。
function createExportBaseline(products, shopName) {
  const baseline = new Map();
  for (const item of products) {
    baseline.set(String(item.id), {
      hadShop: Number(item.is_export) === 1 && hasExportedShop(item.product_export_shop_name, shopName),
      prevExportTime: String(item.export_time || '').trim(),
    });
  }
  return baseline;
}

function isProductExportedNow(item, baselineEntry, shopName) {
  if (!item || Number(item.is_export) !== 1) return false;
  if (!hasExportedShop(item.product_export_shop_name, shopName)) return false;
  // 首次导出到目标店铺：只要已导出且店铺列表中出现目标店铺，即可确认成功，无需比时间。
  if (!baselineEntry || !baselineEntry.hadShop) return true;
  // 重复导出同一店铺：比对服务端 export_time 字符串是否发生变化，不与本机时钟比较。
  const currentExportTime = String(item.export_time || '').trim();
  return Boolean(currentExportTime) && currentExportTime !== baselineEntry.prevExportTime;
}

function isRetryableExportError(error) {
  if (!error || error.isStopped) return false;
  const status = Number(error.status);
  // 明确返回 HTTP 状态码时，仅对网关超时/不可用重试；401/403/400/500 或 HTTP 200 业务 code!==1 直接失败。
  if (Number.isFinite(status) && status > 0) {
    return status === 408 || status === 502 || status === 503 || status === 504;
  }
  const name = String(error.name || '');
  const code = String(error.code || error.cause?.code || '');
  const message = String(error.message || '');
  if (/^(SyntaxError|ReferenceError|RangeError)$/.test(name)) return false;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  if (/^(UND_ERR_|ECONN|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ERR_SOCKET)/.test(code)) return true;
  if (/fetch failed|network|timeout|timed out|socket|hang up|gateway|504|502|503/i.test(message)) return true;
  return false;
}

function isFatalAuthError(error) {
  const status = Number(error && error.status);
  return status === 401 || status === 403;
}

function buildPayloadForProducts(basePayload, pendingProducts) {
  const firstProduct = pendingProducts[0];
  return {
    ...basePayload,
    product_id: pendingProducts.map((item) => item.id).join(','),
    design_product_id: firstProduct ? firstProduct.design_product_id : basePayload.design_product_id,
    is_group_template: firstProduct ? Number(firstProduct.is_group_template ?? -1) : basePayload.is_group_template,
  };
}

async function confirmExportProgress({ pendingProducts, baseline, tag, shopName, auth, confirmedIds, fetchProducts }) {
  try {
    const items = await fetchProducts(tag, auth);
    const map = new Map(items.map((item) => [String(item.id), item]));
    const remaining = [];
    let newlyConfirmed = 0;

    for (const product of pendingProducts) {
      const id = String(product.id);
      if (confirmedIds.has(id)) continue;
      const latest = map.get(id);
      if (isProductExportedNow(latest, baseline.get(id), shopName)) {
        confirmedIds.add(id);
        newlyConfirmed += 1;
      } else {
        remaining.push(product);
      }
    }

    return { remaining, newlyConfirmed, queryFailed: false };
  } catch (error) {
    if (error && (error.isStopped || isFatalAuthError(error))) {
      throw error;
    }
    log('确认导出状态时查询失败，本轮按无新增处理', { error: error.message || String(error) });
    return { remaining: pendingProducts, newlyConfirmed: 0, queryFailed: true };
  }
}

// 504/超时后自适应轮询：
// 1. 立刻查一次（刚写完库即可秒返）；
// 2. 只要后端完成数在持续上涨，就自动延长等待（最多 maxTimeoutMs），不打断正在逐个处理的后端；
// 3. 连续 idleTimeoutMs 没有任何进展，说明后端未在跑或已中断，及时结束轮询去重试剩余产品。
async function waitExportConfirmed({
  pendingProducts,
  totalCount,
  baseline,
  tag,
  shopName,
  auth,
  confirmedIds,
  options = {},
}) {
  const intervalMs = Number.isFinite(options.confirmIntervalMs) ? options.confirmIntervalMs : EXPORT_CONFIRM_INTERVAL_MS;
  const idleTimeoutMs = Number.isFinite(options.confirmIdleTimeoutMs) ? options.confirmIdleTimeoutMs : EXPORT_CONFIRM_IDLE_TIMEOUT_MS;
  const maxTimeoutMs = Number.isFinite(options.confirmMaxTimeoutMs) ? options.confirmMaxTimeoutMs : EXPORT_CONFIRM_MAX_TIMEOUT_MS;
  const fetchProducts = options.fetchProducts || getProductListByTag;
  const sleepFn = options.sleepFn || sleep;
  const nowFn = options.nowFn || Date.now;

  const startedAt = nowFn();
  let lastProgressAt = startedAt;
  let remaining = pendingProducts;

  while (true) {
    throwIfStopped('等待确认成品汇出状态');
    const check = await confirmExportProgress({
      pendingProducts: remaining,
      baseline,
      tag,
      shopName,
      auth,
      confirmedIds,
      fetchProducts,
    });
    remaining = check.remaining;

    if (remaining.length === 0) {
      return { remaining, allDone: true };
    }

    const now = nowFn();
    if (check.newlyConfirmed > 0) {
      lastProgressAt = now;
      log(`后端正在逐个汇出，新增确认 ${check.newlyConfirmed} 个（累计 ${confirmedIds.size}/${totalCount}，剩余 ${remaining.length} 个）`);
    }

    const idleRemaining = idleTimeoutMs - (now - lastProgressAt);
    const maxRemaining = maxTimeoutMs - (now - startedAt);
    if (idleRemaining <= 0 || maxRemaining <= 0) {
      return { remaining, allDone: false };
    }

    const waitMs = Math.min(intervalMs, idleRemaining, maxRemaining);
    log(`后端处理中，已确认 ${confirmedIds.size}/${totalCount}，${Math.max(1, Math.round(waitMs / 1000))}s 后再查`);
    await sleepInterruptible(waitMs, '等待确认成品汇出状态', sleepFn);
  }
}

async function exportTemuWithConfirm({ payload, auth, products, tag, shopName, options = {} }) {
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : EXPORT_RETRY_DELAYS_MS;
  const exportFn = options.exportFn || exportTemu;
  const sleepFn = options.sleepFn || sleep;

  const totalCount = products.length;
  const baseline = createExportBaseline(products, shopName);
  const confirmedIds = new Set();
  let pendingProducts = [...products];
  let lastError = null;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    throwIfStopped('准备发起成品汇出');

    if (attempt > 0) {
      const delay = retryDelaysMs[attempt - 1];
      log(`成品汇出第 ${attempt}/${retryDelaysMs.length} 次重试（待汇出 ${pendingProducts.length}/${totalCount} 个），${Math.round(delay / 1000)}s 后重新提交`);
      await sleepInterruptible(delay, '等待成品汇出重试', sleepFn);
    }

    const attemptPayload = buildPayloadForProducts(payload, pendingProducts);

    try {
      const result = await exportFn(attemptPayload, auth);
      for (const product of pendingProducts) {
        confirmedIds.add(String(product.id));
      }
      pendingProducts = [];
      return { result, confirmedIds, pendingProducts, confirmedByPoll: false };
    } catch (error) {
      if (error && (error.isStopped || isStopRequested())) {
        throw error.isStopped ? error : createStoppedError('成品汇出过程中停止');
      }

      lastError = error;
      log(`成品汇出失败（第 ${attempt + 1} 次请求，本次提交 ${pendingProducts.length} 个）`, {
        url: 'https://usersource.landwu.com/api/teMu/singleExport',
        error: error.message || String(error),
      });

      if (!isRetryableExportError(error)) {
        log('非网关超时/网络异常，直接终止，不轮询不重试');
        error.confirmedIds = confirmedIds;
        error.pendingProducts = pendingProducts;
        throw error;
      }

      const waitResult = await waitExportConfirmed({
        pendingProducts,
        totalCount,
        baseline,
        tag,
        shopName,
        auth,
        confirmedIds,
        options,
      });
      pendingProducts = waitResult.remaining;

      if (waitResult.allDone) {
        log(`后端已确认全部导出成功（${confirmedIds.size}/${totalCount}），无需重试`);
        return { result: null, confirmedIds, pendingProducts: [], confirmedByPoll: true };
      }

      if (attempt < retryDelaysMs.length) {
        log(`确认未完成（已完成 ${confirmedIds.size}/${totalCount}，剩余 ${pendingProducts.length} 个），仅重试剩余产品`);
      } else {
        log(`确认未完成（已完成 ${confirmedIds.size}/${totalCount}，剩余 ${pendingProducts.length} 个），已达到最大重试次数`);
      }
    }
  }

  lastError.confirmedIds = confirmedIds;
  lastError.pendingProducts = pendingProducts;
  throw lastError;
}

function writeProgressReport(args, templateItem, skc, successes, failures) {
  saveReport(args.reportFile, {
    step: 'step3',
    tag: args.tag,
    shopName: args.shopName,
    templateName: args.templateName,
    templateId: templateItem?.id || '',
    skc,
    successes,
    failures,
    summary: {
      successCount: successes.length,
      failureCount: failures.length,
      totalCount: successes.length + failures.length,
    },
    updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
  });
}

function writeFailureReport(args, templateItem, skc, successes, failures, products, error) {
  const message = error && error.message ? error.message : String(error || '第三步失败');
  const finalFailures = failures.length
    ? failures
    : (products.length
      ? products.map((product) => ({
        productId: product.id,
        title: product.title || '',
        designProductId: product.design_product_id || '',
        error: message,
      }))
      : [{ error: message }]);
  saveReport(args.reportFile, {
    step: 'step3',
    ok: false,
    failed: true,
    tag: args.tag || '',
    shopName: args.shopName || '',
    templateName: args.templateName || '',
    templateId: templateItem?.id || '',
    skc,
    successes,
    failures: finalFailures,
    errorMessage: message,
    summary: {
      successCount: successes.length,
      failureCount: finalFailures.length,
      totalCount: Math.max(products.length, successes.length + finalFailures.length),
    },
    updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const successes = [];
  const failures = [];
  let skc = args.skc || '';
  let products = [];
  let templateItem = null;

  try {
    if (!args.tag) throw new Error('缺少 --tag');
    if (!args.shopName) throw new Error('缺少 --shop-name');
    if (!args.templateName) throw new Error('缺少 --template-name');
    if (!skc) skc = buildSkcByShop(args.shopName);

    const auth = loadAuth();

    log(`开始第三步，标签: ${args.tag}`);
    log(`店铺: ${args.shopName}`);
    log(`模板: ${args.templateName}`);
    log(`SKC: ${skc}`);

    const allProducts = await getProductListByTag(args.tag, auth);
    if (!allProducts.length) {
      throw new Error(`未找到标签为 ${args.tag} 的成品`);
    }
    log(`已找到成品 ${allProducts.length} 个`);

    products = [...allProducts];

    const shops = await getShopList(auth);
    const shop = shops.find((item) => item.name === args.shopName);
    if (!shop) {
      throw new Error(`未找到店铺: ${args.shopName}`);
    }
    log('已找到店铺', { shopId: shop.id, shopName: shop.name });

    const templateList = await getTemplateList(shop.id, auth);
    const targetTemplateName = normalizeTemplateName(args.templateName);
    templateItem = templateList.find((item) => normalizeTemplateName(item.template_name) === targetTemplateName);
    if (!templateItem) {
      throw new Error(`未找到模板: ${args.templateName}`);
    }
    log('已找到模板', { templateId: templateItem.id, templateName: templateItem.template_name });

    const templateRecord = await getTemplateRecord(templateItem.id, auth);
    const payload = buildPayload({
      products,
      shop,
      templateItem: clone(templateItem),
      templateRecord: clone(templateRecord),
      skc,
    });

    await saveTemplateRecord(payload, auth);
    log('模板记录已保存');

    const exportOutcome = await exportTemuWithConfirm({
      payload,
      auth,
      products,
      tag: args.tag,
      shopName: shop.name,
    });
    if (exportOutcome.confirmedByPoll) {
      log('本次汇出结果由后端状态确认，未拿到接口直接返回');
    }
    for (const product of products) {
      successes.push({
        productId: product.id,
        title: product.title || '',
        designProductId: product.design_product_id || '',
      });
    }
    writeProgressReport(args, templateItem, skc, successes, failures);
    log('第三步完成');

    console.log(`__RESULT__${JSON.stringify({
      ok: true,
      tag: args.tag,
      shopName: args.shopName,
      templateId: templateItem.id,
      templateName: templateItem.template_name,
      skc,
      count: successes.length,
      successCount: successes.length,
      failureCount: failures.length,
      message: failures.length
        ? `已汇出 ${successes.length} 个产品到 ${args.shopName}，失败 ${failures.length} 个`
        : `已汇出 ${successes.length} 个产品到 ${args.shopName}`,
      productIds: successes.map((item) => item.productId),
      reportFile: args.reportFile,
      failures,
    })}`);
  } catch (error) {
    if (error && (error.isStopped || isStopRequested())) {
      throw error;
    }
    if (
      error
      && error.confirmedIds instanceof Set
      && error.confirmedIds.size > 0
      && products.length > 0
      && !successes.length
      && !failures.length
    ) {
      const message = error.message || String(error || '第三步失败');
      for (const product of products) {
        if (error.confirmedIds.has(String(product.id))) {
          successes.push({
            productId: product.id,
            title: product.title || '',
            designProductId: product.design_product_id || '',
          });
        } else {
          failures.push({
            productId: product.id,
            title: product.title || '',
            designProductId: product.design_product_id || '',
            error: message,
          });
        }
      }
    }
    writeFailureReport(args, templateItem, skc, successes, failures, products, error);
    throw error;
  }
}

module.exports = {
  main,
  _internals: {
    hasExportedShop,
    createExportBaseline,
    isProductExportedNow,
    isRetryableExportError,
    buildPayloadForProducts,
    exportTemuWithConfirm,
  },
};

if (require.main === module) {
  main().catch((error) => {
    console.error('[STEP3-API] 失败:', error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
}
