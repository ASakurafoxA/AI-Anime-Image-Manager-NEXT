import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  default: {
    execFileSync: execFileSyncMock,
  },
  execFileSync: execFileSyncMock,
}));

import {
  dedupeAdapters,
  getDxgiAdapters,
  getGpuName,
  getGpuSelection,
  isDiscreteGpu,
  isRealGpu,
  parseDxgiRows,
  selectPreferredAdapter,
  selectRealGpu,
  selectRealGpuName,
} from "../../../scripts/gpu-probe.mjs";

/**
 * 本机真实抓下来的 DXGI 枚举（2026-11-29 会话#15）：
 *   #0 RTX 4070（接了显示器）、#1 AMD 核显、#2 RX 6400、
 *   #3~#4 是同型号重复条目、#5 是软件渲染。
 * 修复前界面用的是 Win32 顺序（0 Oray/1 GameViewer/2 4070/3 6400/4 核显），
 * 于是"选序号 2 = RTX 4070"被 DirectML 解成了 **DXGI #2 = RX 6400**。
 */
const DXGI_OUTPUT = [
  "GPUADAPT|0|NVIDIA GeForce RTX 4070 Ti SUPER|4318|9865|5376|16376|1|0",
  "GPUADAPT|1|AMD Radeon(TM) Graphics|4098|5056|34691|485|0|0",
  "GPUADAPT|2|AMD Radeon RX 6400|4098|29759|25628|4051|0|0",
  "GPUADAPT|3|NVIDIA GeForce RTX 4070 Ti SUPER|4318|9865|5376|16376|0|0",
  "GPUADAPT|4|NVIDIA GeForce RTX 4070 Ti SUPER|4318|9865|5376|16376|0|0",
  "GPUADAPT|5|Microsoft Basic Render Driver|5140|140|0|0|0|2",
].join("\r\n");

describe("GPU name detection", () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it("filters Oray virtual adapters even when they appear first", () => {
    expect(
      selectRealGpuName([
        "OrayIddDriver Device",
        "NVIDIA GeForce RTX 4060 Laptop GPU",
      ])
    ).toBe("NVIDIA GeForce RTX 4060 Laptop GPU");
    expect(isRealGpu("OrayIddDriver Device")).toBe(false);
  });

  it("returns no name when every adapter is virtual", () => {
    expect(
      selectRealGpuName([
        "OrayIddDriver Device",
        "Microsoft Basic Display Adapter",
      ])
    ).toBeNull();
  });

  // 用户反馈的那个 bug：双显卡笔记本上核显排在前面，旧逻辑"取第一个真实显卡"会挑中核显。
  it("prefers the discrete GPU when the integrated one is listed first", () => {
    const adapters = [
      "Intel(R) UHD Graphics",
      "NVIDIA GeForce RTX 4060 Laptop GPU",
    ];

    expect(isDiscreteGpu(adapters[0])).toBe(false);
    expect(isDiscreteGpu(adapters[1])).toBe(true);
    expect(selectRealGpuName(adapters)).toBe(
      "NVIDIA GeForce RTX 4060 Laptop GPU"
    );
    // 名字列表的序号 = 数组下标（没有 DXGI 信息时的兜底口径）
    expect(selectRealGpu(adapters)).toEqual({
      index: 1,
      name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    });
  });

  it("does not treat an AMD integrated Radeon (APU) as discrete", () => {
    const adapters = [
      "AMD Radeon(TM) Graphics",
      "NVIDIA GeForce RTX 4060 Laptop GPU",
    ];

    expect(selectRealGpuName(adapters)).toBe(
      "NVIDIA GeForce RTX 4060 Laptop GPU"
    );
  });

  it("falls back to the only real adapter when nothing looks discrete", () => {
    expect(selectRealGpu(["Intel(R) UHD Graphics"])).toEqual({
      index: 0,
      name: "Intel(R) UHD Graphics",
    });
  });
});

describe("DXGI adapter enumeration", () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it("parses adapter rows and marks software/virtual entries", () => {
    const adapters = parseDxgiRows(DXGI_OUTPUT);
    expect(adapters).toHaveLength(6);
    expect(adapters[0]).toMatchObject({
      index: 0,
      name: "NVIDIA GeForce RTX 4070 Ti SUPER",
      outputs: 1,
      software: false,
      virtual: false,
    });
    expect(adapters[5]).toMatchObject({
      index: 5,
      name: "Microsoft Basic Render Driver",
      software: true,
      virtual: true,
    });
  });

  // 同一块卡被驱动列出多次（本机 4070 出现 3 次），界面里必须只算一张，
  // 而且保留"接了显示器"的那条 —— 那才是 Windows 认的主适配器。
  it("collapses duplicate entries for the same physical adapter", () => {
    const adapters = dedupeAdapters(parseDxgiRows(DXGI_OUTPUT));
    expect(adapters.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(adapters[0].outputs).toBe(1);
  });

  it("picks the discrete GPU by DXGI index, not array position", () => {
    const adapters = dedupeAdapters(parseDxgiRows(DXGI_OUTPUT));
    expect(selectPreferredAdapter(adapters)).toEqual({
      index: 0,
      name: "NVIDIA GeForce RTX 4070 Ti SUPER",
    });
  });

  it("selects the admitted index even when the integrated GPU comes first", () => {
    const adapters = parseDxgiRows(
      [
        "GPUADAPT|0|AMD Radeon(TM) Graphics|4098|5056|34691|485|1|0",
        "GPUADAPT|1|NVIDIA GeForce RTX 4060 Laptop GPU|4318|10110|5376|8188|0|0",
      ].join("\n")
    );
    expect(selectPreferredAdapter(adapters)).toEqual({
      index: 1,
      name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    });
  });

  it("queries DXGI through powershell and returns the deduped list", () => {
    execFileSyncMock.mockReturnValue(DXGI_OUTPUT);

    const adapters = getDxgiAdapters();
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    const [command, args] = execFileSyncMock.mock.calls[0];
    expect(command).toBe("powershell");
    expect(args).toContain("-EncodedCommand");
    expect(adapters.map((item) => item.index)).toEqual([0, 1, 2]);
    expect(getGpuSelection()).toEqual({
      index: 0,
      name: "NVIDIA GeForce RTX 4070 Ti SUPER",
    });
  });

  // DXGI 枚举失败时不能整个探针挂掉：退回 Win32 名单（老行为），至少还能选出独显名字。
  it("falls back to the Win32 name list when DXGI enumeration fails", () => {
    execFileSyncMock.mockImplementation((command, args) => {
      if (Array.isArray(args) && args.includes("-EncodedCommand")) {
        throw new Error("Add-Type blocked");
      }
      if (command === "powershell") {
        return "Intel(R) UHD Graphics\r\nNVIDIA GeForce RTX 4060 Laptop GPU\r\n";
      }
      return "";
    });

    expect(getGpuName()).toBe("NVIDIA GeForce RTX 4060 Laptop GPU");
    expect(getGpuSelection()).toEqual({
      index: 1,
      name: "NVIDIA GeForce RTX 4060 Laptop GPU",
    });
  });

  it("returns no name when both GPU queries fail", () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error("query failed");
    });

    expect(getGpuName()).toBeNull();
    expect(getDxgiAdapters()).toEqual([]);
  });
});
