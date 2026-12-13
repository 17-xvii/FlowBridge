import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  statSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { OUTPUT_ROOT } from "./config-store.mjs";

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov)$/i;
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export function getEffectiveOutputDir(cfg) {
  const custom = String(cfg?.outputDir || "").trim();
  const dir = custom ? resolve(custom) : OUTPUT_ROOT;
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    mkdirSync(OUTPUT_ROOT, { recursive: true });
    return OUTPUT_ROOT;
  }
}

function collectMediaFiles(rootDir) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && MEDIA_EXT_RE.test(ent.name)) {
        try {
          const st = statSync(full);
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable file
        }
      }
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return files;
}

function pruneEmptySubdirs(rootDir, currentDir = rootDir) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      pruneEmptySubdirs(rootDir, join(currentDir, ent.name));
    }
  }
  if (currentDir !== rootDir) {
    try {
      if (readdirSync(currentDir).length === 0) rmdirSync(currentDir);
    } catch {
      // ignore
    }
  }
}

/**
 * 若用户自定义了出图目录且与当前文件路径不在同一目录树下，把成图归档进用户自定义目录
 */
export function archiveImageToOutputDir(srcPath, targetRoot, subFolder = "FlowBridge") {
  const absSrc = resolve(srcPath);
  const absRoot = resolve(targetRoot);
  if (absSrc.toLowerCase().startsWith(absRoot.toLowerCase())) {
    return absSrc;
  }
  const destDir = join(absRoot, subFolder);
  mkdirSync(destDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const destPath = join(destDir, `${stamp}-${basename(absSrc)}`);
  copyFileSync(absSrc, destPath);
  return destPath;
}

/**
 * 统计出图目录当前占用、文件数以及所在磁盘可用空间（低于 1 GB 自动发出低空间预警）
 */
export function getOutputStorageStats(cfg) {
  const dir = getEffectiveOutputDir(cfg);
  const maxGb = Math.max(1, Number(cfg?.maxOutputStorageGb || 10));
  const files = collectMediaFiles(dir);
  const usedBytes = files.reduce((sum, f) => sum + f.size, 0);

  let diskFreeBytes = null;
  let diskTotalBytes = null;
  try {
    const fsStat = statfsSync(dir);
    diskFreeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
    diskTotalBytes = Number(fsStat.blocks) * Number(fsStat.bsize);
  } catch {
    // ignore
  }

  const lowDiskWarning = diskFreeBytes !== null && diskFreeBytes < GB;
  const nearCapWarning = usedBytes >= maxGb * GB * 0.9;

  return {
    outputDir: dir,
    isCustomDir: Boolean(String(cfg?.outputDir || "").trim()),
    maxGb,
    fileCount: files.length,
    usedBytes,
    usedMb: Number((usedBytes / MB).toFixed(1)),
    usedGb: Number((usedBytes / GB).toFixed(2)),
    usedPercent: Math.min(100, Math.round((usedBytes / (maxGb * GB)) * 100)),
    diskFreeGb: diskFreeBytes !== null ? Number((diskFreeBytes / GB).toFixed(2)) : null,
    diskTotalGb: diskTotalBytes !== null ? Number((diskTotalBytes / GB).toFixed(1)) : null,
    lowDiskWarning,
    nearCapWarning,
  };
}

/**
 * 超出用户设定的保留上限（默认 10 GB，最低不低于 1 GB）时，按时间从最旧到最新自动清理旧出图
 */
export function enforceOutputStorageLimit(cfg) {
  const dir = getEffectiveOutputDir(cfg);
  const maxGb = Math.max(1, Number(cfg?.maxOutputStorageGb || 10));
  const maxBytes = maxGb * GB;
  const files = collectMediaFiles(dir);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  if (total <= maxBytes) {
    return { cleanedCount: 0, freedMb: 0, stats: getOutputStorageStats(cfg) };
  }

  // 最旧的排最前面优先清理；至少保留最新 1 张避免删光当前成图
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let cleanedCount = 0;
  let freedBytes = 0;
  for (let i = 0; i < files.length - 1 && total > maxBytes; i++) {
    try {
      unlinkSync(files[i].path);
      total -= files[i].size;
      freedBytes += files[i].size;
      cleanedCount++;
    } catch {
      // ignore locked file
    }
  }
  if (cleanedCount > 0) pruneEmptySubdirs(dir);
  return {
    cleanedCount,
    freedMb: Number((freedBytes / MB).toFixed(1)),
    stats: getOutputStorageStats(cfg),
  };
}
