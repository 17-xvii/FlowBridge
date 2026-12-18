// 超大 PNG 参考图自动高清轻量化（仅 Windows 原生 .NET System.Drawing，零第三方依赖）：
// - 仅对 > 3 MB 且实际不含真实透明像素的 PNG，保持原分辨率转码为 94% 质量高清 JPG；
// - 含真实透明像素、非 PNG、转码后体积未显著缩小或发生任何异常时，一律静默保留原图。
import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export const REF_OPTIMIZE_MIN_BYTES = 3 * 1024 * 1024; // 3 MB

const PS_TRANSCODE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$srcPath = $env:FB_OPT_SRC
$dstPath = $env:FB_OPT_DST
$img = [System.Drawing.Image]::FromFile($srcPath)
try {
  $w = $img.Width
  $h = $img.Height
  $hasAlpha = $false
  $fmtName = $img.PixelFormat.ToString()
  if ($fmtName -match 'Alpha|Argb|PArgb') {
    $bmp = New-Object System.Drawing.Bitmap($img)
    try {
      $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
      $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      try {
        $stride = [Math]::Abs($data.Stride)
        $bytes = New-Object byte[] ($stride * $h)
        [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
        # 64x64 均匀网格采样 + 四条边缘加密扫描，兼顾极速（<30ms）与透明通道检出率
        $stepY = [Math]::Max(1, [int]($h / 64))
        $stepX = [Math]::Max(1, [int]($w / 64))
        for ($y = 0; $y -lt $h -and -not $hasAlpha; $y += $stepY) {
          $rowOff = $y * $stride
          for ($x = 0; $x -lt $w; $x += $stepX) {
            if ($bytes[$rowOff + ($x * 4) + 3] -lt 250) { $hasAlpha = $true; break }
          }
        }
        if (-not $hasAlpha) {
          $edgeStep = [Math]::Max(1, [int]($w / 256))
          foreach ($y in @(0, ($h - 1))) {
            $rowOff = $y * $stride
            for ($x = 0; $x -lt $w; $x += $edgeStep) {
              if ($bytes[$rowOff + ($x * 4) + 3] -lt 250) { $hasAlpha = $true; break }
            }
            if ($hasAlpha) { break }
          }
        }
        if (-not $hasAlpha) {
          $edgeStepY = [Math]::Max(1, [int]($h / 256))
          for ($y = 0; $y -lt $h; $y += $edgeStepY) {
            $rowOff = $y * $stride
            if ($bytes[$rowOff + 3] -lt 250 -or $bytes[$rowOff + (($w - 1) * 4) + 3] -lt 250) {
              $hasAlpha = $true; break
            }
          }
        }
      } finally {
        $bmp.UnlockBits($data)
      }
    } finally {
      $bmp.Dispose()
    }
  }
  if ($hasAlpha) {
    Write-Output "SKIP_ALPHA:$($w):$($h)"
    exit 0
  }
  $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  if ($null -eq $jpegCodec) {
    Write-Output "SKIP_NO_CODEC:$($w):$($h)"
    exit 0
  }
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]94)
  $outBmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  try {
    $g = [System.Drawing.Graphics]::FromImage($outBmp)
    try {
      $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($img, 0, 0, $w, $h)
    } finally {
      $g.Dispose()
    }
    $outBmp.Save($dstPath, $jpegCodec, $encParams)
  } finally {
    $outBmp.Dispose()
  }
  Write-Output "OK:$($w):$($h)"
} finally {
  $img.Dispose()
}
`;

const PS_TRANSCODE_ENCODED = Buffer.from(PS_TRANSCODE_SCRIPT, "utf16le").toString("base64");

const inFlightByHash = new Map();
const resultCacheByHash = new Map(); // origHash -> { optimized, buf, mime, ext, width, height, origBytes, finalBytes, reason }

function pruneCache() {
  if (resultCacheByHash.size <= 16) return;
  const firstKey = resultCacheByHash.keys().next().value;
  if (firstKey) resultCacheByHash.delete(firstKey);
}

/**
 * 若启用轻量化且输入为 > 3 MB 的 PNG，检测是否含真实透明像素；不含透明则转原分辨率 94% 高清 JPG。
 * @param {Buffer} buf
 * @param {{ mime: string, ext: string, width: number|null, height: number|null }} meta
 * @param {string} origHash
 * @param {{ enabled?: boolean, minBytes?: number }} [opts]
 */
export async function optimizeLargeRefImage(buf, meta, origHash, opts = {}) {
  const enabled = opts.enabled !== false;
  const minBytes = Number(opts.minBytes ?? REF_OPTIMIZE_MIN_BYTES);
  const fallback = {
    optimized: false,
    buf,
    mime: meta?.mime || "image/png",
    ext: meta?.ext || ".png",
    width: meta?.width ?? null,
    height: meta?.height ?? null,
    origBytes: buf?.length || 0,
    finalBytes: buf?.length || 0,
    elapsedMs: 0,
    reason: "",
  };

  if (!enabled || process.platform !== "win32") return fallback;
  if (!buf || buf.length <= minBytes) return fallback;
  if (meta?.ext !== ".png" && meta?.mime !== "image/png") return fallback;

  if (origHash && resultCacheByHash.has(origHash)) {
    const cached = resultCacheByHash.get(origHash);
    return { ...cached, fromCache: true };
  }
  if (origHash && inFlightByHash.has(origHash)) {
    return inFlightByHash.get(origHash);
  }

  const work = (async () => {
    const t0 = Date.now();
    const tag = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const srcPath = join(tmpdir(), `fb-ref-in-${tag}.png`);
    const dstPath = join(tmpdir(), `fb-ref-out-${tag}.jpg`);
    try {
      writeFileSync(srcPath, buf);
      const out = await new Promise((resolve) => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", PS_TRANSCODE_ENCODED], {
          windowsHide: true,
          env: { ...process.env, FB_OPT_SRC: srcPath, FB_OPT_DST: dstPath },
        });
        let stdout = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { child.kill(); } catch {}
            resolve("TIMEOUT");
          }
        }, 12_000);
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.on("exit", (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(code === 0 ? stdout.trim() : `ERR:${code}`);
          }
        });
        child.on("error", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve("SPAWN_ERR");
          }
        });
      });

      const elapsedMs = Date.now() - t0;
      if (out.startsWith("SKIP_ALPHA:")) {
        const res = { ...fallback, elapsedMs, reason: "alpha_preserved" };
        if (origHash) { resultCacheByHash.set(origHash, res); pruneCache(); }
        return res;
      }
      if (!out.startsWith("OK:") || !existsSync(dstPath)) {
        return { ...fallback, elapsedMs, reason: out || "transcode_failed" };
      }
      const jpgBuf = readFileSync(dstPath);
      // 仅当压缩后体积明显更小（至少省 20%）才采用 JPG
      if (!jpgBuf.length || jpgBuf.length >= buf.length * 0.8) {
        const res = { ...fallback, elapsedMs, reason: "no_size_gain" };
        if (origHash) { resultCacheByHash.set(origHash, res); pruneCache(); }
        return res;
      }
      const [, wStr, hStr] = out.split(":");
      const res = {
        optimized: true,
        buf: jpgBuf,
        mime: "image/jpeg",
        ext: ".jpg",
        width: Number(wStr) || meta?.width || null,
        height: Number(hStr) || meta?.height || null,
        origBytes: buf.length,
        finalBytes: jpgBuf.length,
        elapsedMs,
        reason: "png_to_jpg_q94",
      };
      if (origHash) { resultCacheByHash.set(origHash, res); pruneCache(); }
      return res;
    } catch {
      return fallback;
    } finally {
      try { if (existsSync(srcPath)) unlinkSync(srcPath); } catch {}
      try { if (existsSync(dstPath)) unlinkSync(dstPath); } catch {}
    }
  })();

  if (origHash) inFlightByHash.set(origHash, work);
  try {
    return await work;
  } finally {
    if (origHash) inFlightByHash.delete(origHash);
  }
}
