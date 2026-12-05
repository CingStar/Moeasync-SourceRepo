#!/usr/bin/env node

/**
 * 构建/更新 Index.json（数据源索引）
 *
 * 设计要点（相对旧版的修复）：
 * 1) 路径统一转成正斜杠：Windows 下传入 source\xxx.json 也能正确匹配、覆盖旧条目；
 * 2) 索引与目录对账：即使拿不到变更文件列表（CI diff 失败、手动触发、强制推送），
 *    也会把「目录里有但索引里没有」的源补进来、把「索引里有但文件已删」的条目清掉。
 *    这样新源不可能因为 diff 漏报而永远进不了 Index.json；
 * 3) 解析失败不再静默丢条目：保留旧条目并告警；
 * 4) lastUpdate 统一取整（毫秒时间戳），避免索引里出现 1786030691469.4124 这种浮点值；
 * 5) 支持 --changed-files a b c、环境变量 CHANGED_FILES（换行或空格分隔）、--all 三种入口。
 */

const fs = require('fs');
const path = require('path');

// ========== 配置 ==========
const SOURCE_DIR = 'source'; // 源文件目录
const OUTPUT_FILE = 'Index.json'; // 输出索引文件
// =========================

/** 统一路径分隔符为正斜杠 */
function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** 由源文件相对路径得到索引里的 path（去掉 .json） */
function basePathOf(relFile) {
  return toPosix(relFile).replace(/\.json$/, '');
}

/** 判断源是否需要验证（selectorVerify 非空） */
function needVerify(source) {
  const verify = source && source.config && source.config.expansionConfig && source.config.expansionConfig.subjectConfig
    ? source.config.expansionConfig.subjectConfig.selectorVerify
    : undefined;
  if (verify === undefined) return false;
  return typeof verify === 'string' && verify.trim().length > 0;
}

/**
 * 解析单个源文件，返回索引项数组（一个文件可包含多个源）。
 * 解析失败直接抛错，由调用方决定是否保留旧条目。
 */
function extractItemsFromFile(relFile) {
  const absolutePath = path.resolve(process.cwd(), relFile);
  if (!fs.existsSync(absolutePath)) {
    const err = new Error('文件不存在');
    err.code = 'ENOENT_FILE';
    throw err;
  }

  const content = fs.readFileSync(absolutePath, 'utf8');
  const data = JSON.parse(content); // 解析失败会抛错

  const animeSources = data && data.sourceList && data.sourceList.animeSources;
  if (!Array.isArray(animeSources)) {
    const err = new Error('缺少 sourceList.animeSources 数组');
    err.code = 'NO_ANIME_SOURCES';
    throw err;
  }

  const stat = fs.statSync(absolutePath);
  const lastUpdate = Math.round(stat.mtimeMs); // 取整，避免浮点时间戳
  const basePath = basePathOf(relFile);

  const items = [];
  for (let i = 0; i < animeSources.length; i++) {
    const src = animeSources[i];
    const name = src && src.config && src.config.name;
    const version = src && src.version;
    const coverUrl = src && src.config && src.config.iconUrl;
    if (!name || !version) {
      console.warn(`⚠️ 跳过 ${relFile} 中的第 ${i + 1} 个源：缺少 name 或 version`);
      continue;
    }
    items.push({
      name,
      version,
      lastUpdate,
      needVerify: needVerify(src),
      path: basePath,
      cover: coverUrl,
    });
  }
  return items;
}

/** 读取现有 Index.json（不存在或损坏则返回空数组） */
function loadExistingIndex() {
  if (!fs.existsSync(OUTPUT_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    // 归一化：历史数据里存在 1786030691469.4124 这种浮点时间戳，取整后写回
    return parsed.map((e) => (e && typeof e === 'object' && typeof e.lastUpdate === 'number'
      ? { ...e, lastUpdate: Math.round(e.lastUpdate) }
      : e));
  } catch (err) {
    console.warn(`⚠️ 读取现有 ${OUTPUT_FILE} 失败，将按空索引处理: ${err.message}`);
    return [];
  }
}

/** 写回 Index.json */
function saveIndex(indexArray) {
  indexArray.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(indexArray, null, 2), 'utf-8');
  console.log(`✅ ${OUTPUT_FILE} 已更新，共 ${indexArray.length} 个源`);
}

/** 把现有索引项按 path 归组 */
function groupByPath(entries) {
  const map = new Map();
  for (const entry of entries) {
    const key = basePathOf(entry && entry.path ? entry.path : '');
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  }
  return map;
}

/** 列出 source 目录下的所有 .json（相对路径，正斜杠） */
function listSourceFiles() {
  const dir = path.resolve(process.cwd(), SOURCE_DIR);
  if (!fs.existsSync(dir)) {
    console.error(`❌ 源目录不存在: ${dir}`);
    process.exit(1);
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => toPosix(path.join(SOURCE_DIR, f)));
}

/**
 * 全量重建：完全以目录为准。
 */
function fullRebuild() {
  const files = listSourceFiles();
  const all = [];
  for (const rel of files) {
    try {
      all.push(...extractItemsFromFile(rel));
    } catch (err) {
      console.error(`❌ 解析失败，跳过: ${rel} — ${err.message}`);
    }
  }
  saveIndex(all);
}

/**
 * 增量更新 + 目录对账。
 * - 变更文件：重新解析并覆盖其索引项（文件已删则移除该项）
 * - 对账：目录里存在但索引里缺失的源自动补录；索引里残留但文件已删除的条目自动清理
 */
function incrementalUpdate(changedFiles) {
  const map = groupByPath(loadExistingIndex());

  // 1) 处理变更文件
  for (const raw of changedFiles) {
    const rel = toPosix(raw).trim();
    if (!rel || !rel.startsWith(SOURCE_DIR) || !rel.endsWith('.json')) continue;
    const base = basePathOf(rel);
    const absolutePath = path.resolve(process.cwd(), rel);

    if (!fs.existsSync(absolutePath)) {
      map.delete(base);
      console.log(`➖ 移除已删除源: ${rel}`);
      continue;
    }
    try {
      const items = extractItemsFromFile(rel);
      map.set(base, items);
    } catch (err) {
      // 解析失败：保留旧条目，避免索引里凭空少一个源
      console.error(`❌ 解析失败，保留原有索引条目: ${rel} — ${err.message}`);
    }
  }

  // 2) 与目录对账（补录缺失、清理残留）
  const attempted = new Set(changedFiles.map((f) => basePathOf(toPosix(f).trim())));
  const present = new Set();
  for (const rel of listSourceFiles()) {
    const base = basePathOf(rel);
    present.add(base);
    if (!map.has(base) && !attempted.has(base)) {
      try {
        map.set(base, extractItemsFromFile(rel));
        console.log(`➕ 补录缺失索引: ${rel}`);
      } catch (err) {
        console.error(`❌ 解析失败，跳过: ${rel} — ${err.message}`);
      }
    }
  }
  for (const base of Array.from(map.keys())) {
    if (!present.has(base)) {
      map.delete(base);
      console.log(`➖ 清理残留索引（文件已不存在）: ${base}`);
    }
  }

  const newIndex = [];
  for (const entries of map.values()) newIndex.push(...entries);
  saveIndex(newIndex);
}

function parseChangedFiles(argv, envValue) {
  const idx = argv.indexOf('--changed-files');
  if (idx >= 0) {
    return argv.slice(idx + 1);
  }
  if (envValue) {
    return envValue.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function main() {
  const argv = process.argv.slice(2);

  if (argv.includes('--all')) {
    console.log('执行全量重建...');
    fullRebuild();
    return;
  }

  const changedFiles = parseChangedFiles(argv, process.env.CHANGED_FILES);

  if (changedFiles.length === 0) {
    // 没有变更列表（首次接入 / diff 失败 / 手动触发）时不做全量重建，
    // 只做"对账"：补齐缺失条目、清理残留条目，已有条目的 lastUpdate 保持不变。
    console.log('未提供变更文件列表，执行索引对账（补齐缺失 / 清理残留）...');
    incrementalUpdate([]);
  } else {
    console.log('增量更新，变更文件:', changedFiles);
    incrementalUpdate(changedFiles);
  }
}

main();
