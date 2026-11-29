/**
 * GPU capability probe worker.
 *
 * Lightweight one-shot worker that probes DirectML GPU availability.
 * 用一个**仍然存在的 onnx**（默认 = 当前嵌入模型，中文 CLIP）建一次 DML 会话，
 * 以此判断 DML 能不能用。
 *
 * ⚠️ 自用（2026-10-17，用户口径）：**SFace 人脸链路已整体剔除** ✗ ——
 * 这里原来拿 `face/face_detection_yunet_2023mar.onnx` 当"试金石"，
 * 而那些人脸模型已经删了 → 探针会永远返回 `Model not found` ✗，
 * 表现为"GPU 检测失败、全部掉回 CPU"（角色识别也吃不到显卡）。
 * 现在改成**由主进程把模型路径传进来**（`modelPath`），并保留一个兜底：
 * 找不到就用 `models/` 下任一存在的 onnx 试（DML 能不能建会话与模型内容无关）。
 *
 * IPC Protocol:
 *   Parent → { type: "probe", modelsDir: "...", modelPath?: "..." }
 *   Worker → { type: "result", dmlAvailable, gpuName?, gpuIndex?, dmlDeviceId?, error?, probeTimeMs }
 *   Worker exits with code 0.
 *
 * Timeout is enforced by the parent — this worker has no self-timeout.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// ── GPU name detection (best-effort, no extra dependencies) ──────────

const VIRTUAL_GPU_PATTERNS = [
  /virtual/i,
  /mumu/i,
  /oray/i,
  /remote\s*display/i,
  /basic\s*display/i,
  /hyper-?v/i,
  /vmware/i,
  /virtualbox/i,
  /citrix/i,
  /parsec/i,
  /software/i,
  /indirect\s*display/i,
];

/**
 * 独立显卡的命名特征。
 *
 * ⚠️ 故意**不**写宽泛的 `/radeon/i` 或 `/vega/i`：AMD 核显（APU）也叫
 * "AMD Radeon(TM) Graphics"，写宽了会把核显当独显。
 */
const DISCRETE_GPU_PATTERNS = [
  /nvidia/i,
  /geforce/i,
  /\brtx\b/i,
  /\bgtx\b/i,
  /quadro/i,
  /\btitan\b/i,
  /radeon\s+(rx|pro\s+w|vii)/i,
  /intel\s+arc/i,
  /\barc\s+[ab]\d/i,
];

const LINE_BREAK_RE = /\r?\n/u;
const GPU_QUERY_TIMEOUT_MS = 15_000;
/** DXGI 的软件渲染适配器（WARP）。它不能跑 D3D12 业务，直接从下拉框里剔除。 */
const BASIC_RENDER_DRIVER_RE = /basic\s*render\s*driver/i;

export function isRealGpu(name) {
  return !VIRTUAL_GPU_PATTERNS.some((p) => p.test(name));
}

export function isDiscreteGpu(name) {
  return DISCRETE_GPU_PATTERNS.some((p) => p.test(name));
}

/**
 * 把"名字列表"或"适配器对象列表"统一成 { index, name, virtual }。
 *
 * ⚠️ 2026-11-29（会话#15）**这是"选显卡不生效"的根因修复点**：
 * 适配器序号必须来自 **DXGI 枚举**（DirectML 的 `deviceId` 就是这个序号），
 * 绝不能再用 `Win32_VideoController` 的顺序 —— 两者顺序并不一致：
 * 本机 Win32 是 `0 Oray 虚拟显示器 / 1 GameViewer 虚拟显示器 / 2 RTX 4070 / 3 RX 6400 / 4 核显`，
 * 而 DXGI（DirectML 实际认的）是 `0 RTX 4070 / 1 核显 / 2 RX 6400`。
 * 结果就是界面选「RTX 4070（序号 2）」→ DirectML 拿到 2 → 真跑在 **RX 6400** 上。
 */
function normalizeAdapterEntry(entry, position) {
  if (typeof entry === "string") {
    return { index: position, name: entry, virtual: !isRealGpu(entry) };
  }
  const name = entry?.name ?? null;
  return {
    index: Number.isInteger(entry?.index) ? entry.index : position,
    name,
    virtual: entry?.virtual ?? (name === null ? false : !isRealGpu(name)),
  };
}

/**
 * 从适配器列表里挑一块要用的显卡，返回 `{ index, name }`。
 *
 * 双显卡笔记本上适配器列表常把核显排在前面，"取第一个真实显卡"
 * 就会挑中核显（用户反馈的 bug：界面显示 Intel 核显、DirectML 也落在核显上）。
 * 所以这里**先找独立显卡**，找不到才退回第一个真实显卡。
 *
 * 返回的 index 可直接当 DirectML 的 `deviceId` 使用（见 handleProbe）。
 * 入参既可以是名字数组（老调用/老测试），也可以是带 `index` 的适配器对象
 * —— 去重后数组下标已经不等于 deviceId，必须显式读 `index`。
 */
export function selectRealGpu(entries) {
  const real = [];
  for (let position = 0; position < entries.length; position++) {
    const adapter = normalizeAdapterEntry(entries[position], position);
    if (!adapter.virtual) {
      real.push(adapter);
    }
  }
  if (real.length === 0) {
    return null;
  }
  const pick =
    real.find((candidate) => isDiscreteGpu(candidate.name)) || real[0];
  return { index: pick.index, name: pick.name };
}

/** 兼容旧调用：只要名字。 */
export function selectRealGpuName(entries) {
  return selectRealGpu(entries)?.name ?? null;
}

/**
 * 自动模式"该用哪块卡"：优先独显，其次第一个真实适配器。
 *
 * 和 `selectRealGpu` 一样只返回 `{ index, name }`：
 * `index` 是 DXGI 序号（去重/过滤后数组位置已经不能当 deviceId 用）。
 */
export function selectPreferredAdapter(adapters) {
  const real = adapters.filter((adapter) => !adapter.virtual);
  if (real.length === 0) {
    return null;
  }
  const pick = real.find((adapter) => isDiscreteGpu(adapter.name)) || real[0];
  return { index: pick.index, name: pick.name };
}

function parseWmicGpuNames(raw) {
  return raw
    .trim()
    .split(LINE_BREAK_RE)
    .map((line) => line.split(",")[1]?.trim())
    .filter((name) => name && name !== "Name");
}

function parsePowerShellGpuNames(raw) {
  return raw
    .trim()
    .split(LINE_BREAK_RE)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 查询本机显卡名列表（原始顺序，含虚拟适配器）。
 *
 * ⚠️ 顺序是**先 PowerShell**：wmic 自 Windows 11 24H2（Build 26100）起改为
 * "按需功能"、默认不再预装（实测 Build 26100 上 `wmic` 已不存在），
 * 旧版把它当首选只会白等一次超时。wmic 仅作旧系统兜底。
 * 超时放宽到 15 s：PowerShell + CIM 查询冷启动实测约 4.6 s，原来 5 s 太紧。
 */
export function getGpuList() {
  try {
    const raw = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
      ],
      { timeout: GPU_QUERY_TIMEOUT_MS, encoding: "utf-8" }
    );
    const names = parsePowerShellGpuNames(raw);
    // 只在拿到"真实"显卡时才采用本结果；全是虚拟适配器时退回 wmic。
    if (names.some((name) => isRealGpu(name))) {
      return names;
    }
  } catch {
    /* fall through to wmic */
  }

  // 旧系统兜底：wmic（Win11 24H2+ 可能已不存在）
  try {
    const raw = execFileSync(
      "wmic",
      ["path", "Win32_VideoController", "get", "name", "/format:csv"],
      { timeout: GPU_QUERY_TIMEOUT_MS, encoding: "utf-8" }
    );
    return parseWmicGpuNames(raw);
  } catch {
    /* fall through */
  }

  return [];
}

// ── DXGI adapter enumeration (the order DirectML actually uses) ──────

/**
 * 用 DXGI 枚举适配器 —— **DirectML 的 `deviceId` 就是这个枚举里的序号**。
 *
 * ⚠️ 为什么不能用 `Win32_VideoController`（2026-11-29 会话#15 修的就是这个）：
 * 两者顺序不同。本机 Win32 = `0 Oray 虚拟显示器 / 1 GameViewer 虚拟显示器 /
 * 2 RTX 4070 Ti SUPER / 3 RX 6400 / 4 AMD 核显`，而 DXGI = `0 RTX 4070 /
 * 1 核显 / 2 RX 6400 / 3~4 同型号重复条目 / 5 软件渲染`。
 * 于是界面选「RTX 4070（序号 2）」→ DirectML 拿到 `deviceId: 2` → 实际跑在 **RX 6400** 上
 * （用户看到"选了独显，6400 却被占满"，实机验证：序号 0 = 4070 约 26ms/张，
 * 序号 2 = 6400 约 128ms/张，慢 5 倍）。
 *
 * 实现：PowerShell 里 `Add-Type` 内联 C#，P/Invoke `dxgi.dll` 的
 * `CreateDXGIFactory1` + `IDXGIFactory1::EnumAdapters1`，输出 `index|名字|厂商|设备|子系统|显存|输出数|标志`。
 * 用 `-EncodedCommand`（UTF-16LE + base64）传过去，避免命令行引号/中文转义问题。
 *
 * 代价：每次探测多花约 1~1.5 s（只在内置 C# 编译这一段），
 * 比原来那条 `Get-CimInstance Win32_VideoController`（冷启动约 4.6 s）还快一点。
 */
const DXGI_QUERY_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = @'
using System;
using System.Runtime.InteropServices;

public static class AimDxgiAdapters {
  [DllImport("dxgi.dll", ExactSpelling = true)]
  private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct AdapterDesc {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Name;
    public uint VendorId;
    public uint DeviceId;
    public uint SubSysId;
    public uint Revision;
    public UIntPtr DedicatedVideoMemory;
    public UIntPtr DedicatedSystemMemory;
    public UIntPtr SharedSystemMemory;
    public long Luid;
    public uint Flags;
  }

  [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFactory {
    [PreserveSig] int SetPrivateData(ref Guid name, int size, IntPtr data);
    [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr unknown);
    [PreserveSig] int GetPrivateData(ref Guid name, ref int size, IntPtr data);
    [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
    [PreserveSig] int EnumAdapters(int index, out IntPtr adapter);
    [PreserveSig] int MakeWindowAssociation(IntPtr hwnd, int flags);
    [PreserveSig] int GetWindowAssociation(out IntPtr hwnd);
    [PreserveSig] int CreateSwapChain(IntPtr device, IntPtr desc, out IntPtr swapChain);
    [PreserveSig] int CreateSoftwareAdapter(IntPtr module, out IntPtr adapter);
    [PreserveSig] int EnumAdapters1(int index, out IntPtr adapter);
    [PreserveSig] int IsCurrent();
  }

  [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAdapter {
    [PreserveSig] int SetPrivateData(ref Guid name, int size, IntPtr data);
    [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr unknown);
    [PreserveSig] int GetPrivateData(ref Guid name, ref int size, IntPtr data);
    [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
    [PreserveSig] int EnumOutputs(uint index, out IntPtr output);
    [PreserveSig] int GetDesc(out AdapterDesc desc);
    [PreserveSig] int CheckInterfaceSupport(ref Guid name, out long version);
    [PreserveSig] int GetDesc1(out AdapterDesc desc);
  }

  public static void Print() {
    Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IntPtr factoryPtr;
    int hr = CreateDXGIFactory1(ref iid, out factoryPtr);
    if (hr != 0) {
      throw new Exception("CreateDXGIFactory1 failed: 0x" + hr.ToString("X8"));
    }
    IFactory factory = (IFactory)Marshal.GetObjectForIUnknown(factoryPtr);
    for (int i = 0; i < 12; i++) {
      IntPtr adapterPtr;
      if (factory.EnumAdapters1(i, out adapterPtr) != 0) {
        break;
      }
      IAdapter adapter = (IAdapter)Marshal.GetObjectForIUnknown(adapterPtr);
      AdapterDesc desc;
      bool hasDesc = adapter.GetDesc1(out desc) == 0;
      int outputs = 0;
      for (uint o = 0; o < 8; o++) {
        IntPtr outputPtr;
        if (adapter.EnumOutputs(o, out outputPtr) != 0) {
          break;
        }
        outputs++;
        Marshal.Release(outputPtr);
      }
      if (hasDesc) {
        ulong vramMb = desc.DedicatedVideoMemory.ToUInt64() / 1048576UL;
        Console.Out.WriteLine(
          "GPUADAPT|" + i + "|" + desc.Name + "|" + desc.VendorId + "|" + desc.DeviceId + "|" +
          desc.SubSysId + "|" + vramMb + "|" + outputs + "|" + desc.Flags);
      }
      Marshal.Release(adapterPtr);
    }
    Marshal.Release(factoryPtr);
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
[AimDxgiAdapters]::Print()
`;

const DXGI_QUERY_COMMAND = Buffer.from(DXGI_QUERY_SCRIPT, "utf16le").toString(
  "base64"
);

const DXGI_QUERY_TIMEOUT_MS = 20_000;
/** 探针上限：一次最多验这么多块卡（去重后正常只有 1~3 块）。 */
const MAX_PROBED_ADAPTERS = 6;

/**
 * 解析 DXGI 输出行。行格式：`GPUADAPT|序号|名字|厂商|设备|子系统|显存MB|输出数|标志`。
 * 标志位 `0x2` = DXGI_ADAPTER_FLAG_SOFTWARE（软件渲染，虚拟/兜底适配器）。
 */
export function parseDxgiRows(raw) {
  const adapters = [];
  for (const line of String(raw ?? "").split(LINE_BREAK_RE)) {
    if (!line.startsWith("GPUADAPT|")) {
      continue;
    }
    const parts = line.split("|");
    if (parts.length < 9) {
      continue;
    }
    const index = Number.parseInt(parts[1], 10);
    const name = parts[2]?.trim() || null;
    if (!Number.isInteger(index) || index < 0 || !name) {
      continue;
    }
    const flags = Number.parseInt(parts[8], 10) || 0;
    // DXGI_ADAPTER_FLAG_SOFTWARE = 0x2；用取模代替按位与（项目 biome 禁用位运算）
    const software = flags % 4 >= 2 || BASIC_RENDER_DRIVER_RE.test(name);
    adapters.push({
      index,
      name,
      vendorId: Number.parseInt(parts[3], 10) || 0,
      deviceIdNum: Number.parseInt(parts[4], 10) || 0,
      subSysId: Number.parseInt(parts[5], 10) || 0,
      dedicatedVideoMemoryMb: Number.parseInt(parts[6], 10) || 0,
      outputs: Number.parseInt(parts[7], 10) || 0,
      software,
      virtual: software || !isRealGpu(name),
    });
  }
  return adapters;
}

/**
 * 同一块卡可能被 DXGI 列多次（本机 4070 Ti SUPER 就出现了 3 条、LUID 各不相同）。
 * 这些是同一块物理卡的别名条目，界面里应该只算一张卡，否则用户会看到三个同名选项、
 * 而且选哪个都分不清。按 `厂商:设备:子系统` 归并：
 *   · 优先留"接了显示器"的那条（`EnumOutputs > 0`）；
 *   · 否则留序号最小的。
 *
 * ⚠️ 副作用：两台**同型号**显卡会被并成一条（消费机极少见，先这么处理）。
 * 软件渲染适配器（Microsoft Basic Render Driver）直接剔除 —— 它不能跑 D3D12。
 */
export function dedupeAdapters(adapters) {
  const unique = new Map();
  for (const adapter of adapters) {
    if (adapter.software) {
      continue;
    }
    const key = `${adapter.vendorId}:${adapter.deviceIdNum}:${adapter.subSysId}`;
    const previous = unique.get(key);
    if (!previous) {
      unique.set(key, adapter);
      continue;
    }
    const score = (item) => (item.outputs > 0 ? 10_000 : 0) - item.index;
    if (score(adapter) > score(previous)) {
      unique.set(key, adapter);
    }
  }
  return [...unique.values()].sort((a, b) => a.index - b.index);
}

/** DXGI 枚举（失败时返回空数组，调用方回退到 Win32 名单）。 */
export function getDxgiAdapters() {
  try {
    const raw = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        DXGI_QUERY_COMMAND,
      ],
      {
        timeout: DXGI_QUERY_TIMEOUT_MS,
        encoding: "utf-8",
        windowsHide: true,
      }
    );
    return dedupeAdapters(parseDxgiRows(raw));
  } catch {
    return [];
  }
}

/** 查列表并挑一块，返回 { name, index }；没有"真实"显卡时返回 null。 */
export function getGpuSelection() {
  // 首选 DXGI：序号和 DirectML 一致；枚举失败才退回 Win32 名单（老行为）。
  const dxgi = getDxgiAdapters();
  if (dxgi.length > 0) {
    return selectRealGpu(dxgi);
  }
  return selectRealGpu(getGpuList());
}

export function getGpuName() {
  return getGpuSelection()?.name ?? null;
}

// ── onnxruntime-node lazy-load (same pattern as face-worker / embed-worker) ──

let _ort = null;
function loadOrt() {
  if (_ort) {
    return _ort;
  }
  const require = createRequire(import.meta.url);
  try {
    _ort = require("onnxruntime-node");
  } catch {
    // Fallback: packaged builds may alias node_modules elsewhere.
    const projectRoot = path.resolve(import.meta.dirname, "..");
    _ort = require(path.join(projectRoot, "node_modules", "onnxruntime-node"));
  }
  return _ort;
}

// ── Probe handler ────────────────────────────────────────────────────

/**
 * 挑一个"用来试 DML 的 onnx"。
 *
 * 优先用主进程传进来的 `modelPath`（当前嵌入模型 = 中文 CLIP）；
 * 没传/不存在时退回扫描 `models/` 下的常见位置 ——
 * 建 DML 会话只需要**一个真实存在的 onnx**，与模型内容、输入形状无关。
 */
function resolveProbeModel(modelsDir, modelPath) {
  if (modelPath && fs.existsSync(modelPath)) {
    return modelPath;
  }
  const candidates = [
    path.join(
      modelsDir,
      "Xenova",
      "chinese-clip-vit-base-patch16",
      "onnx",
      "model_quantized.onnx"
    ),
    path.join(
      modelsDir,
      "Xenova",
      "chinese-clip-vit-base-patch16",
      "onnx",
      "vision_model_quantized.onnx"
    ),
    path.join(
      modelsDir,
      "Xenova",
      "siglip-base-patch16-224",
      "onnx",
      "model_quantized.onnx"
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  // 最后一招：models/ 下递归找第一个 .onnx（跳过已废弃的 face/ 目录）
  try {
    const stack = [modelsDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "face") {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name.endsWith(".onnx")) {
          return full;
        }
      }
    }
  } catch {
    /* 扫不到就算了，下面会报"没模型" */
  }
  return null;
}

async function handleProbe(modelsDir, modelPath) {
  const probeStart = Date.now();

  const probeModel = resolveProbeModel(modelsDir, modelPath);

  if (!probeModel) {
    process.send?.({
      type: "result",
      dmlAvailable: false,
      error: `No ONNX model available for GPU probe under ${modelsDir}`,
      probeTimeMs: Date.now() - probeStart,
    });
    process.exit(0);
    return;
  }

  /*
   * 适配器清单**必须来自 DXGI**（DirectML 的 deviceId 就是 DXGI 序号）。
   * DXGI 枚举失败（极少见：Add-Type 被策略禁用等）才退回 Win32 名单 —— 那时序号可能对不上，
   * 但至少维持旧行为，不至于整个探针报错。见 `getDxgiAdapters` 的注释。
   */
  const dxgiAdapters = getDxgiAdapters();
  const candidates =
    dxgiAdapters.length > 0
      ? dxgiAdapters
      : getGpuList().map((name, index) => ({
          index,
          name,
          outputs: 0,
          software: false,
          virtual: !isRealGpu(name),
        }));
  const selection = selectPreferredAdapter(candidates);
  // 一块卡都列不出来时，仍然试一次序号 0（老行为：至少能测出 DML 是否可用）。
  const probeTargets =
    candidates.length > 0
      ? candidates.slice(0, MAX_PROBED_ADAPTERS)
      : [{ index: 0, name: null, virtual: false }];

  const createSession = async (executionProviders) => {
    const { InferenceSession } = await loadOrt();
    // DML-only session — if this throws, DML is unavailable (JS-catchable).
    return InferenceSession.create(probeModel, {
      executionProviders,
      logSeverityLevel: 3,
    });
  };

  /** 试一块适配器：能建会话就算可用（序号对不上/驱动不支持会抛错）。 */
  const probeAdapter = async (candidate) => {
    const startedAt = Date.now();
    const deviceId = candidate.index;
    const name = candidate.name ?? null;
    // 虚拟显示适配器（向日葵 / UU 远程 / IDD）也能建 DML 会话，但对用户没意义，
    // 打上标记让界面把它从下拉框里过滤掉。
    const virtual =
      candidate.virtual === true || (name ? !isRealGpu(name) : false);
    try {
      const session = await createSession([{ name: "dml", deviceId }]);
      try {
        await session.release?.();
      } catch {
        /* best-effort */
      }
      return {
        deviceId,
        name,
        ok: true,
        probeTimeMs: Date.now() - startedAt,
        virtual,
      };
    } catch (err) {
      return {
        deviceId,
        name,
        ok: false,
        error: err.message || String(err),
        probeTimeMs: Date.now() - startedAt,
        virtual,
      };
    }
  };

  try {
    /*
     * 逐块试：确认每个 DXGI 序号真能建起 DirectML 会话，界面才能给出可信的下拉列表。
     * 序号来自 DXGI（不是数组下标），去重后它们的值不连续，别再用 for 下标推。
     */
    const adapters = [];
    for (const candidate of probeTargets) {
      adapters.push(await probeAdapter(candidate));
    }

    const usable = adapters.filter((a) => a.ok);
    // 优先用"挑中的那块"（独显）；它不可用就退到第一个可用适配器；都没有则用系统默认。
    let dmlDeviceId = null;
    if (selection && usable.some((a) => a.deviceId === selection.index)) {
      dmlDeviceId = selection.index;
    } else if (usable.length > 0) {
      dmlDeviceId = usable[0].deviceId;
    }

    if (usable.length === 0) {
      // 一个序号都不行：用系统默认适配器再试一次（等价于不带 deviceId）。
      const fallback = await createSession(["dml"]);
      try {
        await fallback.release?.();
      } catch {
        /* best-effort */
      }
    }

    process.send?.({
      type: "result",
      adapters,
      dmlAvailable: true,
      dmlDeviceId,
      gpuIndex: selection?.index ?? null,
      gpuName: selection?.name || "DirectML Compatible GPU",
      probeTimeMs: Date.now() - probeStart,
    });
  } catch (err) {
    process.send?.({
      type: "result",
      adapters: [],
      dmlAvailable: false,
      dmlDeviceId: null,
      error: err.message || String(err),
      gpuIndex: selection?.index ?? null,
      probeTimeMs: Date.now() - probeStart,
    });
  }

  process.exit(0);
}

// ── Message loop ─────────────────────────────────────────────────────

process.on("message", (msg) => {
  if (msg?.type === "probe") {
    handleProbe(msg.modelsDir, msg.modelPath);
  }
});
