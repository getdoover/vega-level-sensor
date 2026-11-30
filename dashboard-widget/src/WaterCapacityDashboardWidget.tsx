import "./styles.css";

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import RemoteComponentWrapper from "customer_site/RemoteComponentWrapper";
import { useRemoteParams } from "customer_site/useRemoteParams";

import {
  useAgentChannel,
  useDeviceMap,
  useMultiAgentAggregates,
  useMultiAgentChannelMessages,
  type DeviceMapEntry,
} from "doover-js/react";
import { extractSnowflakeId, generateSnowflakeIdAtTime } from "doover-js";

import dayjs from "dayjs";
import localizedFormat from "dayjs/plugin/localizedFormat";
import relativeTime from "dayjs/plugin/relativeTime";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowDown,
  ArrowUp,
  Download,
  ExternalLink,
  Maximize2,
  X,
} from "lucide-react";

dayjs.extend(localizedFormat);
dayjs.extend(relativeTime);

const DAY_MS = 86_400_000;
const DEFAULT_HISTORY_DAYS = 7;
const MAX_HISTORY_DAYS = 90;
const WEEK_MS = 7 * DAY_MS;
// Server max is 1500; a week of Agbot readings (re-sent ~11x each) is ~700.
const AGENT_MSG_LIMIT = 1000;
const LEGACY_AGENT_MSG_LIMIT = 500;
const DEFAULT_TITLE = "Stored Water";
const DEFAULT_UNIT = "ML";

// Level apps the dashboard can read. Full capacity comes from capacityTag when
// the app publishes one, otherwise it's derived from volume and percent full.
interface LevelSource {
  app: string;
  volumeTag: string;
  capacityTag?: string;
  percentTag?: string;
}
const LEVEL_SOURCES: LevelSource[] = [
  { app: "vega_level_sensor", volumeTag: "last_volume", capacityTag: "full_volume" },
  { app: "agbot_device", volumeTag: "litres", percentTag: "fill_level" },
  { app: "analog_level_sensor", volumeTag: "level_volume", percentTag: "level_filled_percentage" },
];
// Below this, volume / percent is too noisy to derive full capacity from.
const MIN_PERCENT_FOR_CAPACITY = 5;
// A gap between the window edge and the nearest reading is drawn as assumed
// history once it exceeds the larger of these.
const MIN_ASSUMED_GAP_MS = 6 * 3_600_000;
const ASSUMED_GAP_FRACTION = 0.05;
const NO_DEVICES_HINT =
  "Configure extended permissions for devices running Vega Level Sensor, Agbot or Analog Level Sensor, or list storages explicitly in the dashboard config.";
const LEGACY_UI_VOLUME_PATH = "state.children.vegameterlastVolume";
const STACK_COLORS = [
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
  "#be123c",
  "#4d7c0f",
  "#9333ea",
  "#0f766e",
];
const RANGE_OPTIONS = [
  { label: "24h", days: 1 },
  { label: "7d", days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
];

type ScaleMode = "capacity" | "fit";
const SCALE_OPTIONS: { label: string; mode: ScaleMode; title: string }[] = [
  { label: "Capacity", mode: "capacity", title: "Scale the axis to total storage capacity" },
  { label: "Fit", mode: "fit", title: "Zoom the axis to the stored level" },
];
const DEFAULT_SCALE_MODE: ScaleMode = "capacity";

interface UiRemoteComponentWater {
  app_key: string;
}

interface LevelInstall {
  appKey: string;
  source: LevelSource;
}

interface Labels {
  title: string;
  unit: string;
}

const LabelsContext = createContext<Labels>({ title: DEFAULT_TITLE, unit: DEFAULT_UNIT });

interface WaterDeviceEntry extends DeviceMapEntry {
  id: string;
  name?: string | null;
  display_name?: string | null;
  app_installs?: {
    name?: string | null;
    display_name?: string | null;
    application_name?: string | null;
  }[];
  type?: {
    name?: string | null;
  } | null;
}

interface DashboardDeploymentConfig {
  applications?: Record<
    string,
    {
      default_history_days?: number | string | null;
      title?: string | null;
      unit?: string | null;
      storages?: unknown;
    }
  >;
}

// One row on the dashboard. Auto-detected storages are one per device (id is
// the device id); configured storages name a device and volume tag explicitly,
// so one device can carry several.
interface StorageDef {
  id: string;
  deviceId: string;
  device: WaterDeviceEntry | null;
  displayName: string;
  appKey: string | null;
  volumePath: string | null;
  fullCapacityPath: string | null;
  percentPath: string | null;
  fixedFullCapacity: number | null;
  multiplier: number;
  configured: boolean;
}

interface TagAggregate {
  data?: Record<string, unknown> | null;
  last_updated?: number | string | null;
}

interface UiStateData {
  state?: {
    children?: Record<string, unknown> | null;
  } | null;
}

interface ChannelMessage {
  id?: string | number | null;
  timestamp?: number | string | null;
  data?: unknown;
  channel?: {
    agent_id?: string | number | null;
  } | null;
}

interface CapacityPoint {
  t: number;
  value: number;
  // Not a reading: the nearest known level carried across a gap in history.
  assumed?: boolean;
}

interface PrimitiveLeaf {
  path: string;
  value: string | number | boolean | null;
}

interface LegacyMarker {
  path: string;
  value: string;
}

interface LegacyUiCapacity {
  value: number | null;
  fullCapacity: number | null;
  path: string | null;
}

interface StackedCapacitySeries {
  key: string;
  name: string;
  color: string;
  assumed?: boolean;
}

interface StackedCapacityData {
  data: Array<Record<string, number | string | null>>;
  series: StackedCapacitySeries[];
}

interface DeviceRow {
  id: string;
  deviceId: string;
  name: string;
  displayName: string;
  deviceTypeName: string | null;
  chartColor: string;
  levelAppKey: string | null;
  legacyMarkerValue: string | null;
  capacity: number | null;
  fullCapacity: number | null;
  lastUpdated: number | null;
  history: CapacityPoint[];
  change: number | null;
  // Why a configured storage has no reading, for display in place of the bar.
  problem: string | null;
}

type SortKey = "name" | "capacity" | "fullCapacity" | "change" | "lastUpdated";
type SortDir = "asc" | "desc";

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function numFromDisplay(value: unknown): number | null {
  const direct = num(value);
  if (direct != null) return direct;
  if (typeof value !== "string" || value.includes("$")) return null;
  const match = value.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  return num(match[0]);
}

function toEpochMs(value: unknown): number | null {
  const n = num(value);
  if (n == null || n <= 0) return null;
  return n < 100_000_000_000 ? n * 1000 : n;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function displayNameOf(device: WaterDeviceEntry): string {
  return device.display_name || device.name || device.id;
}

function sourceOfInstall(install: NonNullable<WaterDeviceEntry["app_installs"]>[number]): LevelSource | null {
  const values = [install.name, install.display_name, install.application_name]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.toLowerCase());
  return (
    LEVEL_SOURCES.find(({ app }) =>
      values.some(
        (v) =>
          v === app ||
          v.startsWith(`${app}_`) ||
          v.startsWith(`${app}-`) ||
          v.includes(app.replace(/_/g, " ")),
      ),
    ) ?? null
  );
}

function levelInstallOf(device: WaterDeviceEntry): LevelInstall | null {
  for (const install of device.app_installs ?? []) {
    const source = sourceOfInstall(install);
    const appKey = typeof install.name === "string" ? install.name.trim() : "";
    if (source && appKey) return { appKey, source };
  }
  return null;
}

function capacityPathFor(install: LevelInstall | null): string | null {
  return install ? `${install.appKey}.${install.source.volumeTag}` : null;
}

function fullCapacityPathFor(install: LevelInstall | null): string | null {
  return install?.source.capacityTag ? `${install.appKey}.${install.source.capacityTag}` : null;
}

function percentPathFor(install: LevelInstall | null): string | null {
  return install?.source.percentTag ? `${install.appKey}.${install.source.percentTag}` : null;
}

function trimmed(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return typeof value === "number" ? String(value) : "";
}

function autoStorages(devices: WaterDeviceEntry[]): StorageDef[] {
  return devices.map((device) => {
    const install = levelInstallOf(device);
    return {
      id: device.id,
      deviceId: device.id,
      device,
      displayName: displayNameOf(device),
      appKey: install?.appKey ?? null,
      volumePath: capacityPathFor(install),
      fullCapacityPath: fullCapacityPathFor(install),
      percentPath: percentPathFor(install),
      fixedFullCapacity: null,
      multiplier: 1,
      configured: false,
    };
  });
}

// Storages listed in the dashboard config: any device and "app_key.tag" volume
// tag, with full capacity given as a fixed number or another tag.
function configuredStorages(entries: unknown, devices: WaterDeviceEntry[]): StorageDef[] {
  if (!Array.isArray(entries)) return [];
  const devicesById = new Map(devices.map((d) => [d.id, d]));
  const seen = new Set<string>();
  const out: StorageDef[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const deviceId = trimmed(entry.device);
    const volumePath = trimmed(entry.volume_tag);
    if (!deviceId || !volumePath) continue;
    const id = `${deviceId}:${volumePath}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const device = devicesById.get(deviceId) ?? null;
    const fixed = num(entry.full_capacity);
    const multiplier = num(entry.multiplier);
    out.push({
      id,
      deviceId,
      device,
      displayName: trimmed(entry.name) || (device ? displayNameOf(device) : volumePath),
      appKey: volumePath.split(".")[0] || null,
      volumePath,
      fullCapacityPath: trimmed(entry.full_capacity_tag) || null,
      percentPath: null,
      fixedFullCapacity: fixed != null && fixed > 0 ? fixed : null,
      multiplier: multiplier != null && multiplier > 0 ? multiplier : 1,
      configured: true,
    });
  }
  return out;
}

function derivedFullCapacity(volume: number | null, percent: number | null): number | null {
  if (volume == null || percent == null || percent < MIN_PERCENT_FOR_CAPACITY) return null;
  return volume / (percent / 100);
}

function maxRangeBound(element: unknown): number | null {
  const ranges = (element as { ranges?: unknown } | null)?.ranges;
  if (!Array.isArray(ranges)) return null;
  let max: number | null = null;
  for (const range of ranges) {
    const record = range as { max?: unknown; to?: unknown; upper?: unknown; value?: unknown } | null;
    const bound = num(record?.max) ?? num(record?.to) ?? num(record?.upper) ?? num(record?.value);
    if (bound != null && (max == null || bound > max)) max = bound;
  }
  return max;
}

function primitiveLeaves(value: unknown, path = ""): PrimitiveLeaf[] {
  if (value == null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return [{ path, value: value as PrimitiveLeaf["value"] }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => primitiveLeaves(item, path ? `${path}.${index}` : String(index)));
  }
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    primitiveLeaves(item, path ? `${path}.${key}` : key),
  );
}

function legacyMarkerFromTagData(data: unknown): LegacyMarker | null {
  if (isRecord(data)) {
    const entries = Object.entries(data).filter(([, value]) => value != null);
    if (entries.length === 1) {
      const [key] = entries[0];
      if (key.toLowerCase().includes("legacy")) return { path: key, value: key };
    }
  }

  const leaves = primitiveLeaves(data).filter((leaf) => leaf.value != null);
  if (leaves.length !== 1) return null;
  const [leaf] = leaves;
  if (typeof leaf.value !== "string" || !leaf.value.toLowerCase().includes("legacy")) return null;
  return { path: leaf.path, value: leaf.value };
}

function elementText(element: Record<string, unknown>, path: string): string {
  const parts = [
    path,
    element.name,
    element.displayString,
    element.display_name,
    element.label,
    element.units,
  ];
  const ranges = element.ranges;
  if (Array.isArray(ranges)) {
    for (const range of ranges) {
      if (isRecord(range)) parts.push(range.label, range.name);
    }
  }
  return parts
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .toLowerCase();
}

function numericElementValue(element: Record<string, unknown>): number | null {
  for (const key of [
    "currentValue",
    "current_value",
    "value",
    "displayValue",
    "display_value",
    "lastValue",
    "last_value",
    "rawValue",
    "raw_value",
  ]) {
    const value = numFromDisplay(element[key]);
    if (value != null) return value;
  }
  return null;
}

function legacyCapacityFromUiState(uiState: unknown): LegacyUiCapacity {
  const candidates: Array<LegacyUiCapacity & { score: number }> = [];

  const legacyVolume = resolveDottedValue(uiState, LEGACY_UI_VOLUME_PATH);
  if (isRecord(legacyVolume)) {
    const fullCapacity = maxRangeBound(legacyVolume);
    const value = numericElementValue(legacyVolume);
    if (fullCapacity != null || value != null) {
      return {
        value,
        fullCapacity,
        path: LEGACY_UI_VOLUME_PATH,
      };
    }
  }

  const visit = (node: unknown, path: string) => {
    if (!isRecord(node)) return;

    const fullCapacity = maxRangeBound(node);
    if (fullCapacity != null && fullCapacity > 0) {
      const text = elementText(node, path);
      const units = typeof node.units === "string" ? node.units.toLowerCase() : "";
      const hasCapacityName = /\b(volume|capacity|storage)\b/.test(text);
      const hasWaterName = /\b(water|tank|dam|level)\b/.test(text);
      const hasCapacityUnits = /\b(ml|megs?|mega\s*litres?|megalitres?|litres?|l|m3|m\^3)\b/.test(units);
      const isPercent = units === "%" || units.includes("percent");
      const isClearlySensor =
        /\b(reliability|distance|sensor|battery|signal|rssi|db)\b/.test(text) ||
        units === "db";

      if (!isClearlySensor || hasCapacityName || hasCapacityUnits) {
        const value = numericElementValue(node);
        let score = 0;
        if (hasCapacityName) score += 100;
        if (hasCapacityUnits) score += 70;
        if (hasWaterName) score += 30;
        if (value != null) score += 20;
        if (text.includes("full")) score += 10;
        if (isPercent) score -= 50;
        if (isClearlySensor) score -= 100;
        if (score > 0 || value != null) {
          candidates.push({ value, fullCapacity, path, score });
        }
      }
    }

    const children = node.children;
    if (isRecord(children)) {
      for (const [key, child] of Object.entries(children)) {
        visit(child, path ? `${path}.children.${key}` : `children.${key}`);
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "children" || key === "ranges") continue;
      if (isRecord(child)) visit(child, path ? `${path}.${key}` : key);
    }
  };

  visit(uiState, "");
  candidates.sort((a, b) => b.score - a.score || (b.fullCapacity ?? 0) - (a.fullCapacity ?? 0));
  const best = candidates[0];
  return best
    ? { value: best.value, fullCapacity: best.fullCapacity, path: best.path || null }
    : { value: null, fullCapacity: null, path: null };
}

// Derive a reservoir's full volume from the device's published UI state: the
// Vega "volume" gauge sets its top range bound to the full storage volume.
// Lets the dashboard show capacity for already-deployed devices that don't yet
// publish the full_volume tag.
function fullVolumeFromUiState(
  uiState: UiStateData | undefined,
  appKey: string | null,
): number | null {
  if (!appKey) return null;
  const app = uiState?.state?.children?.[appKey] as
    | { children?: Record<string, unknown> | null }
    | undefined;
  const children = app?.children;
  if (!children || typeof children !== "object") return null;

  const preferred = maxRangeBound(children.volume);
  if (preferred != null) return preferred;

  for (const element of Object.values(children)) {
    const bound = maxRangeBound(element);
    if (bound != null) return bound;
  }
  return null;
}

function tagNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const parts = path.split(".");
  return parts[parts.length - 1] ?? null;
}

function resolveDottedValue(source: unknown, path: string | null | undefined): unknown {
  if (!path || source == null || typeof source !== "object") return null;
  let current: unknown = source;
  for (const part of path.split(".")) {
    if (current == null || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function resolveDottedNumber(source: unknown, path: string | null | undefined): number | null {
  return num(resolveDottedValue(source, path));
}

function resolveCapacityNumber(source: unknown, path: string | null | undefined): number | null {
  const direct = num(source);
  if (direct != null) return direct;
  if (!path || source == null || typeof source !== "object") return null;

  const record = source as Record<string, unknown>;
  const dotted = resolveDottedNumber(record, path);
  if (dotted != null) return dotted;

  const flattened = num(record[path]);
  if (flattened != null) return flattened;

  const tagName = tagNameFromPath(path);
  return tagName ? num(record[tagName]) : null;
}

// Configured tags are read at exactly the path given; auto-detected ones keep
// the looser lookup, which also accepts a bare tag name.
function resolveStorageNumber(
  source: unknown,
  path: string | null | undefined,
  storage: StorageDef,
): number | null {
  if (!storage.configured) return resolveCapacityNumber(source, path);
  if (!path || !isRecord(source)) return null;
  const value = resolveDottedNumber(source, path) ?? num(source[path]);
  return value == null ? null : value * storage.multiplier;
}

function legacyCapacityValueFromUiState(uiState: unknown, path: string | null): number | null {
  if (!path) return legacyCapacityFromUiState(uiState).value;
  const currentValue = numFromDisplay(resolveDottedValue(uiState, `${path}.currentValue`));
  if (currentValue != null) return currentValue;

  const element = resolveDottedValue(uiState, path);
  return isRecord(element) ? numericElementValue(element) : null;
}

function legacyBridgeTimestamp(uiStateMessageData: unknown): number | null {
  return toEpochMs(
    isRecord(uiStateMessageData)
      ? uiStateMessageData.doover_legacy_bridge_at
      : null,
  );
}

function timestampFromSnowflake(id: unknown): number | null {
  if (typeof id !== "string" && typeof id !== "number") return null;
  try {
    return extractSnowflakeId(String(id)).timestamp;
  } catch {
    return null;
  }
}

function latestChange(points: CapacityPoint[]): number | null {
  if (points.length < 2) return null;
  return points[points.length - 1].value - points[0].value;
}

function filterPoints(points: CapacityPoint[], days: number): CapacityPoint[] {
  const cutoff = Date.now() - Math.max(1, days) * DAY_MS;
  return points.filter((p) => p.t >= cutoff);
}

function chartCapacity(value: number | null): number {
  return Math.max(0, value ?? 0);
}

// Latest point at or before t. Ahead of the first point it returns that first
// point, so a series doesn't read as empty in the short lead-in before its
// first reading (longer lead-ins are covered by assumed points).
function pointAt(points: CapacityPoint[], t: number): CapacityPoint | null {
  let latest: CapacityPoint | null = points[0] ?? null;
  for (const p of points) {
    if (p.t > t) break;
    latest = p;
  }
  return latest;
}

// History over the window with gaps at either end filled by assumed points:
// before the first reading the level is taken to be that reading (or the
// current level when the window holds none), and after the last reading it is
// held to now. Charts draw assumed stretches dashed. Short gaps are left alone
// so regularly reporting storages aren't dashed at the edges.
function paddedHistory(row: DeviceRow, days: number, pad: boolean): CapacityPoint[] {
  const points = filterPoints(row.history, days);
  if (!pad) return points;
  const now = Date.now();
  const rangeMs = Math.max(1, days) * DAY_MS;
  const start = now - rangeMs;
  const gap = Math.max(MIN_ASSUMED_GAP_MS, rangeMs * ASSUMED_GAP_FRACTION);

  if (points.length === 0) {
    if (row.capacity == null) return points;
    return [
      { t: start, value: row.capacity, assumed: true },
      { t: now, value: row.capacity, assumed: true },
    ];
  }

  const out: CapacityPoint[] = [];
  const first = points[0];
  if (first.t - start > gap) {
    out.push({ t: start, value: first.value, assumed: true });
    out.push({ t: first.t - 1, value: first.value, assumed: true });
  }
  out.push(...points);
  const last = points[points.length - 1];
  if (now - last.t > gap) {
    out.push({ t: last.t + 1, value: last.value, assumed: true });
    out.push({ t: now, value: last.value, assumed: true });
  }
  return out;
}

function buildFarmSeries(
  rows: DeviceRow[],
  farmHistory: CapacityPoint[],
  days: number,
  pad: boolean,
): CapacityPoint[] {
  const configuredFarm = filterPoints(farmHistory, days);
  if (configuredFarm.length > 0) return configuredFarm;

  const histories = rows
    .map((r) => paddedHistory(r, days, pad))
    .filter((h) => h.length > 0);
  if (histories.length === 0) return [];

  const timestamps = [...new Set(histories.flatMap((h) => h.map((p) => p.t)))].sort(
    (a, b) => a - b,
  );
  return timestamps.map((t) => {
    let total = 0;
    for (const h of histories) {
      total += chartCapacity(pointAt(h, t)?.value ?? null);
    }
    return { t, value: total };
  });
}

// With splitAssumed, each storage's assumed stretches go to a second series
// (same stack, drawn dashed) and the two are null wherever the other applies.
// Without it, assumed and real values share one series (used for export).
function buildStackedFarmData(
  rows: DeviceRow[],
  days: number,
  { pad = true, splitAssumed = false }: { pad?: boolean; splitAssumed?: boolean } = {},
): StackedCapacityData {
  const seriesRows = rows
    .map((row, index) => {
      const history = paddedHistory(row, days, pad);
      return {
        key: `device_${index}`,
        assumedKey: `device_${index}_assumed`,
        name: row.displayName,
        color: row.chartColor,
        history,
        hasAssumed: splitAssumed && history.some((p) => p.assumed),
      };
    })
    .filter((row) => row.history.length > 0);

  if (seriesRows.length === 0) return { data: [], series: [] };

  const timestamps = [...new Set(seriesRows.flatMap((row) => row.history.map((p) => p.t)))].sort(
    (a, b) => a - b,
  );

  const data = timestamps.map((t) => {
    const point: Record<string, number | string | null> = {
      t,
      label: dayjs(t).format("D MMM HH:mm"),
    };
    for (const row of seriesRows) {
      const latest = pointAt(row.history, t);
      const value = chartCapacity(latest?.value ?? null);
      if (!row.hasAssumed) {
        point[row.key] = value;
      } else if (latest?.assumed) {
        point[row.key] = null;
        point[row.assumedKey] = value;
      } else {
        point[row.key] = value;
        point[row.assumedKey] = null;
      }
    }
    return point;
  });

  return {
    data,
    series: seriesRows.flatMap(({ key, assumedKey, name, color, hasAssumed }) => [
      { key, name, color },
      ...(hasAssumed ? [{ key: assumedKey, name: `${name} (assumed)`, color, assumed: true }] : []),
    ]),
  };
}

// Agbots re-send each reading many times; keep only value changes (plus the
// latest point) so long ranges stay light to chart.
function collapseRepeats(points: CapacityPoint[]): CapacityPoint[] {
  return points.filter(
    (p, i) => i === 0 || i === points.length - 1 || p.value !== points[i - 1].value,
  );
}

function mergeHistory(primary: CapacityPoint[], fallback: CapacityPoint[]): CapacityPoint[] {
  if (primary.length === 0) return fallback;
  if (fallback.length === 0) return primary;

  const byTimestamp = new Map<number, CapacityPoint>();
  for (const p of fallback) byTimestamp.set(p.t, p);
  for (const p of primary) byTimestamp.set(p.t, p);
  return [...byTimestamp.values()].sort((a, b) => a.t - b.t);
}

function fmtCapacity(value: number | null, unit: string): string {
  if (value == null) return "-";
  return `${Math.round(value).toLocaleString()} ${unit}`;
}

function fmtChange(value: number | null, unit: string): string {
  if (value == null) return "-";
  const sign = value > 0 ? "+" : "";
  return `${sign}${fmtCapacity(value, unit)}`;
}

function fmtTime(value: number | null): string {
  if (value == null) return "-";
  return dayjs(value).fromNow();
}

function percentFull(value: number | null, full: number | null): number | null {
  if (full == null || full <= 0 || value == null) return null;
  return Math.round((chartCapacity(value) / full) * 100);
}

// Export the current storages and their levels over the selected window to a
// multi-sheet .xlsx. xlsx is loaded on demand so it stays out of the initial
// bundle.
async function exportStoragesToExcel(rows: DeviceRow[], days: number, { title, unit }: Labels): Promise<void> {
  const XLSX = await import("xlsx");

  const roundOrNull = (value: number | null): number | null =>
    value == null ? null : Math.round(value);

  const wb = XLSX.utils.book_new();

  const summaryHeader = [
    "Storage",
    `Current Level (${unit})`,
    `Full Capacity (${unit})`,
    "Percent Full (%)",
    `Change over ${days}d (${unit})`,
    "Last Updated",
  ];
  const summaryRows = rows.map((row) => [
    row.displayName,
    roundOrNull(row.capacity),
    roundOrNull(row.fullCapacity),
    percentFull(row.capacity, row.fullCapacity),
    roundOrNull(row.change),
    row.lastUpdated ? dayjs(row.lastUpdated).format("YYYY-MM-DD HH:mm") : null,
  ]);
  const summary = XLSX.utils.aoa_to_sheet([summaryHeader, ...summaryRows]);
  summary["!cols"] = [{ wch: 28 }, { wch: 18 }, { wch: 18 }, { wch: 16 }, { wch: 20 }, { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, summary, "Summary");

  const { data, series } = buildStackedFarmData(rows, days);
  const levelsHeader = ["Time", ...series.map((s) => `${s.name} (${unit})`)];
  const levelsRows = data.map((point) => [
    dayjs(num(point.t) ?? 0).format("YYYY-MM-DD HH:mm"),
    ...series.map((s) => roundOrNull(num(point[s.key]))),
  ]);
  const levels = XLSX.utils.aoa_to_sheet([levelsHeader, ...levelsRows]);
  levels["!cols"] = [{ wch: 18 }, ...series.map(() => ({ wch: 16 }))];
  XLSX.utils.book_append_sheet(wb, levels, "Levels Over Time");

  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "storage";
  XLSX.writeFile(wb, `${slug}-${days}d-${dayjs().format("YYYYMMDD-HHmm")}.xlsx`);
}

function sortRows(rows: DeviceRow[], key: SortKey, dir: SortDir): DeviceRow[] {
  const factor = dir === "asc" ? 1 : -1;
  const sorted = [...rows].sort((a, b) => {
    if (key === "name") return a.displayName.localeCompare(b.displayName) * factor;
    const av = a[key] ?? Number.NEGATIVE_INFINITY;
    const bv = b[key] ?? Number.NEGATIVE_INFINITY;
    return (av - bv) * factor;
  });
  return sorted;
}

function SortHeader({
  label,
  sortKey,
  current,
  dir,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  current: SortKey;
  dir: SortDir;
  onSort: (key: SortKey) => void;
}) {
  const active = current === sortKey;
  return (
    <th>
      <button type="button" onClick={() => onSort(sortKey)}>
        {label}
        {active ? dir === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} /> : null}
      </button>
    </th>
  );
}

function CapacityChart({
  title,
  points,
  emptyLabel,
}: {
  title: string;
  points: CapacityPoint[];
  emptyLabel: string;
}) {
  const data = points.map((p) => ({
    t: p.t,
    label: dayjs(p.t).format("D MMM HH:mm"),
    value: p.assumed ? null : p.value,
    assumedValue: p.assumed ? p.value : null,
  }));
  const readings = points.filter((p) => !p.assumed).length;
  const hasAssumed = readings < points.length;
  const { unit } = useContext(LabelsContext);

  return (
    <div className="water-panel">
      <div className="water-panel-header">
        <span className="water-panel-title">{title}</span>
        <span className="water-muted">
          {readings} points{hasAssumed ? " · dashed = assumed, no readings" : ""}
        </span>
      </div>
      <div className="water-chart">
        {data.length === 0 ? (
          <div className="water-empty">{emptyLabel}</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 8, right: 18, bottom: 4, left: 2 }}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="t"
                tickFormatter={(t) => dayjs(t).format("D MMM")}
                stroke="var(--muted-foreground)"
                tick={{ fontSize: 11 }}
                type="number"
                domain={["dataMin", "dataMax"]}
              />
              <YAxis
                stroke="var(--muted-foreground)"
                tick={{ fontSize: 11 }}
                tickFormatter={(v) => `${v}`}
                width={42}
              />
              <Tooltip
                labelFormatter={(label) => dayjs(Number(label)).format("ddd, LLL")}
                formatter={(value, name) => [fmtCapacity(num(value), unit), name]}
                contentStyle={{
                  background: "var(--popover)",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  color: "var(--popover-foreground)",
                  fontSize: 12,
                }}
              />
              <Line
                dataKey="value"
                dot={false}
                isAnimationActive={false}
                name="Capacity"
                stroke="var(--primary)"
                strokeWidth={2}
                type="monotone"
              />
              {hasAssumed && (
                <Line
                  dataKey="assumedValue"
                  dot={false}
                  isAnimationActive={false}
                  name="Assumed"
                  stroke="var(--primary)"
                  strokeDasharray="5 4"
                  strokeOpacity={0.7}
                  strokeWidth={2}
                  type="linear"
                />
              )}
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}

function FarmCapacityChart({
  title,
  rows,
  days,
  onDaysChange,
  scaleMode,
  onScaleModeChange,
  emptyLabel,
  loading,
}: {
  title: string;
  rows: DeviceRow[];
  days: number;
  onDaysChange: (days: number) => void;
  scaleMode: ScaleMode;
  onScaleModeChange: (mode: ScaleMode) => void;
  emptyLabel: string;
  loading: boolean;
}) {
  // Gaps are only filled once history has loaded, so a part-loaded range isn't
  // drawn as assumed.
  const { data, series } = useMemo(
    () => buildStackedFarmData(rows, days, { pad: !loading, splitAssumed: true }),
    [rows, days, loading],
  );
  const { unit } = useContext(LabelsContext);

  const totalFullCapacity = useMemo(() => {
    const total = rows.reduce((sum, row) => sum + (row.fullCapacity ?? 0), 0);
    return total > 0 ? total : null;
  }, [rows]);

  const maxStacked = useMemo(() => {
    let max = 0;
    for (const point of data) {
      let stacked = 0;
      for (const item of series) stacked += num(point[item.key]) ?? 0;
      if (stacked > max) max = stacked;
    }
    return max;
  }, [data, series]);

  // "capacity" scales the axis to total storage capacity (the dotted line sits
  // near the top); "fit" zooms to the stored-water level for detail.
  const yMax = useMemo(() => {
    const ceiling =
      scaleMode === "capacity" ? Math.max(maxStacked, totalFullCapacity ?? 0) : maxStacked;
    return ceiling > 0 ? Math.ceil(ceiling * 1.05) : "auto";
  }, [scaleMode, maxStacked, totalFullCapacity]);

  return (
    <div className="water-panel">
      <div className="water-panel-header">
        <span className="water-panel-title">{title}</span>
        <div className="water-panel-controls">
          {loading && <span className="water-muted">Loading history...</span>}
          {totalFullCapacity != null && (
            <div className="water-range-group" aria-label="Axis scaling">
              {SCALE_OPTIONS.map((option) => (
                <button
                  key={option.mode}
                  className="water-range-button"
                  type="button"
                  title={option.title}
                  onClick={() => onScaleModeChange(option.mode)}
                  aria-pressed={scaleMode === option.mode}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
          <div className="water-range-group" aria-label="Timeline length">
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.days}
                className="water-range-button"
                type="button"
                onClick={() => onDaysChange(option.days)}
                aria-pressed={days === option.days}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="water-chart">
        {data.length === 0 ? (
          <div className="water-empty">{loading ? "Loading history..." : emptyLabel}</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data} margin={{ top: 8, right: 18, bottom: 4, left: 2 }}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
              <XAxis
                dataKey="t"
                tickFormatter={(t) => dayjs(Number(t)).format("D MMM")}
                stroke="var(--muted-foreground)"
                tick={{ fontSize: 11 }}
                type="number"
                domain={["dataMin", "dataMax"]}
              />
              <YAxis
                stroke="var(--muted-foreground)"
                tick={{ fontSize: 11 }}
                tickFormatter={(v) => fmtCapacity(num(v), unit)}
                domain={[0, yMax]}
                width={64}
              />
              <Tooltip
                labelFormatter={(label) => dayjs(Number(label)).format("ddd, LLL")}
                formatter={(value, name) => [fmtCapacity(num(value), unit), name]}
                contentStyle={{
                  background: "var(--popover)",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  color: "var(--popover-foreground)",
                  fontSize: 12,
                }}
              />
              {totalFullCapacity != null && (
                <ReferenceLine
                  y={totalFullCapacity}
                  stroke="var(--muted-foreground)"
                  strokeDasharray="6 4"
                  strokeWidth={1.5}
                  ifOverflow={scaleMode === "capacity" ? "extendDomain" : "hidden"}
                  label={{
                    value: `Total capacity ${fmtCapacity(totalFullCapacity, unit)}`,
                    position: "insideTopRight",
                    fill: "var(--muted-foreground)",
                    fontSize: 11,
                  }}
                />
              )}
              {series.map((item) => (
                <Area
                  key={item.key}
                  dataKey={item.key}
                  fill={item.color}
                  fillOpacity={item.assumed ? 0.25 : 0.62}
                  isAnimationActive={false}
                  name={item.name}
                  stackId="capacity"
                  stroke={item.color}
                  strokeDasharray={item.assumed ? "5 4" : undefined}
                  strokeWidth={1.5}
                  type="monotone"
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}

function Summary({ rows, farmSeries }: { rows: DeviceRow[]; farmSeries: CapacityPoint[] }) {
  const latestFarm = farmSeries.length ? farmSeries[farmSeries.length - 1].value : null;
  const currentTotal = rows.reduce((sum, r) => sum + chartCapacity(r.capacity), 0);
  const hasConfiguredDevice = rows.some((r) => r.levelAppKey || r.legacyMarkerValue);
  const shownTotal = latestFarm ?? (hasConfiguredDevice ? currentTotal : null);
  const { title, unit } = useContext(LabelsContext);

  return (
    <div className="water-summary">
      <span className="water-chip">
        Storages <strong>{rows.length}</strong>
      </span>
      <span className="water-chip">
        {title} <strong>{fmtCapacity(shownTotal, unit)}</strong>
      </span>
    </div>
  );
}

function FillBar({
  value,
  full,
  color,
}: {
  value: number | null;
  full: number | null;
  color: string;
}) {
  const { unit } = useContext(LabelsContext);
  if (full == null || full <= 0 || value == null) {
    return <span className="water-muted">Capacity unknown</span>;
  }
  const pct = Math.max(0, Math.min(100, (chartCapacity(value) / full) * 100));
  return (
    <span
      className="water-fillbar"
      title={`${pct.toFixed(0)}% full (${fmtCapacity(value, unit)} of ${fmtCapacity(full, unit)})`}
    >
      <span className="water-fillbar-track">
        <span
          className="water-fillbar-fill"
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      </span>
      <span className="water-fillbar-label">{pct.toFixed(0)}%</span>
    </span>
  );
}

function DeviceTable({
  rows,
  sortKey,
  sortDir,
  onSort,
  onOpen,
}: {
  rows: DeviceRow[];
  sortKey: SortKey;
  sortDir: SortDir;
  onSort: (key: SortKey) => void;
  onOpen: (row: DeviceRow) => void;
}) {
  const { unit } = useContext(LabelsContext);
  return (
    <div className="water-panel">
      <div className="water-panel-header">
        <span className="water-panel-title">Storage Devices</span>
      </div>
      <div className="water-list-wrap">
        <table className="water-table">
          <thead>
            <tr>
              <SortHeader label="Storage" sortKey="name" current={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Level / Capacity" sortKey="capacity" current={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Change" sortKey="change" current={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Updated" sortKey="lastUpdated" current={sortKey} dir={sortDir} onSort={onSort} />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td className="water-empty" colSpan={4}>
                  No devices found. {NO_DEVICES_HINT}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id} onClick={() => onOpen(row)}>
                  <td>
                    <span className="water-device-cell">
                      <span className="water-device-color" style={{ backgroundColor: row.chartColor }} aria-hidden="true" />
                      <span className="water-device-name">
                        <strong title={row.displayName}>{row.displayName}</strong>
                        {row.problem ? (
                          <span className="water-problem" title={row.problem}>
                            {row.problem}
                          </span>
                        ) : (
                          <FillBar value={row.capacity} full={row.fullCapacity} color={row.chartColor} />
                        )}
                      </span>
                    </span>
                  </td>
                  <td className="water-level-cell">
                    {fmtCapacity(row.capacity, unit)}
                    {row.fullCapacity != null && (
                      <span className="water-capacity-secondary"> / {fmtCapacity(row.fullCapacity, unit)}</span>
                    )}
                  </td>
                  <td className={row.change != null && row.change < 0 ? "water-negative" : "water-positive"}>
                    {fmtChange(row.change, unit)}
                  </td>
                  <td title={row.lastUpdated ? dayjs(row.lastUpdated).format("ddd, LLL") : undefined}>
                    {fmtTime(row.lastUpdated)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DeviceQuickView({
  row,
  days,
  historyLoading,
  onClose,
}: {
  row: DeviceRow | null;
  days: number;
  historyLoading: boolean;
  onClose: () => void;
}) {
  const { unit } = useContext(LabelsContext);
  if (!row) return null;

  return createPortal(
    <>
      <div className="water-overlay" onClick={onClose} />
      <div className="water-dialog" role="dialog" aria-modal="true" aria-labelledby="water-dialog-title">
        <div className="water-dialog-header">
          <div>
            <h2 id="water-dialog-title" className="water-dialog-title">
              {row.displayName}
            </h2>
            <div className="water-muted">{row.deviceTypeName || row.deviceId}</div>
          </div>
          <button className="water-dialog-close" type="button" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="water-detail-stats">
          <div className="water-stat">
            <span>Level</span>
            <strong>{fmtCapacity(row.capacity, unit)}</strong>
          </div>
          <div className="water-stat">
            <span>Change</span>
            <strong className={row.change != null && row.change < 0 ? "water-negative" : "water-positive"}>
              {fmtChange(row.change, unit)}
            </strong>
          </div>
          <div className="water-stat">
            <span>Updated</span>
            <strong>{fmtTime(row.lastUpdated)}</strong>
          </div>
        </div>

        <CapacityChart
          title={`${row.displayName} Capacity`}
          points={paddedHistory(row, days, !historyLoading)}
          emptyLabel={row.problem ?? "No capacity history for this storage yet."}
        />

        <div className="water-detail-actions">
          <Link className="water-button water-button-primary" to={`/agent/${row.deviceId}`} onClick={onClose}>
            <ExternalLink size={14} />
            Open device page
          </Link>
        </div>
      </div>
    </>,
    document.body,
  );
}

function FullscreenDialog({
  rows,
  tableRows,
  farmSeries,
  days,
  onDaysChange,
  scaleMode,
  onScaleModeChange,
  historyLoading,
  sortKey,
  sortDir,
  onSort,
  onOpen,
  onClose,
}: {
  rows: DeviceRow[];
  tableRows: DeviceRow[];
  farmSeries: CapacityPoint[];
  days: number;
  onDaysChange: (days: number) => void;
  scaleMode: ScaleMode;
  onScaleModeChange: (mode: ScaleMode) => void;
  historyLoading: boolean;
  sortKey: SortKey;
  sortDir: SortDir;
  onSort: (key: SortKey) => void;
  onOpen: (row: DeviceRow) => void;
  onClose: () => void;
}) {
  const labels = useContext(LabelsContext);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return createPortal(
    <div className="water-fullscreen" role="dialog" aria-modal="true" aria-labelledby="water-fullscreen-title">
      <div className="water-fullscreen-header">
        <div>
          <h2 id="water-fullscreen-title" className="water-dialog-title">
            {labels.title}
          </h2>
          <div className="water-muted">Fleet storage overview</div>
        </div>
        <div className="water-actions">
          <button
            className="water-button"
            type="button"
            onClick={() => {
              void exportStoragesToExcel(rows, days, labels).catch((error) => {
                console.error("Failed to export storages to Excel", error);
              });
            }}
            disabled={rows.length === 0}
            title="Export to Excel"
            aria-label="Export storages to Excel"
          >
            <Download size={14} />
          </button>
          <button className="water-dialog-close" type="button" onClick={onClose} aria-label="Close fullscreen">
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="water-fullscreen-content">
        <Summary rows={rows} farmSeries={farmSeries} />
        <FarmCapacityChart
          title={labels.title}
          rows={rows}
          days={days}
          onDaysChange={onDaysChange}
          scaleMode={scaleMode}
          onScaleModeChange={onScaleModeChange}
          emptyLabel={`No capacity history yet. ${NO_DEVICES_HINT}`}
          loading={historyLoading}
        />
        <DeviceTable
          rows={tableRows}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={onSort}
          onOpen={onOpen}
        />
      </div>
    </div>,
    document.body,
  );
}

function WaterCapacityDashboardWidgetInner({ uiElement }: { uiElement: UiRemoteComponentWater }) {
  const params = useRemoteParams();
  const agentId = params?.agentId == null ? undefined : String(params.agentId);
  const dashboardAppKey = uiElement?.app_key ?? "";

  const { data: deploymentConfig } = useAgentChannel<DashboardDeploymentConfig>(
    agentId,
    "deployment_config",
  );
  const dashboardConfig = deploymentConfig?.applications?.[dashboardAppKey] ?? {};
  const configuredDays = Math.min(
    MAX_HISTORY_DAYS,
    Math.max(1, num(dashboardConfig.default_history_days) ?? DEFAULT_HISTORY_DAYS),
  );
  const labels = useMemo<Labels>(
    () => ({
      title: dashboardConfig.title?.trim() || DEFAULT_TITLE,
      unit: dashboardConfig.unit?.trim() || DEFAULT_UNIT,
    }),
    [dashboardConfig.title, dashboardConfig.unit],
  );

  const [rangeDays, setRangeDays] = useState(configuredDays);
  useEffect(() => setRangeDays(configuredDays), [configuredDays]);

  const [scaleMode, setScaleMode] = useState<ScaleMode>(DEFAULT_SCALE_MODE);

  const { devices, isLoading: devicesLoading } = useDeviceMap<WaterDeviceEntry>(
    agentId,
    dashboardAppKey,
  );
  // Configured storages replace auto-detection; with none configured, every
  // permitted device running a known level app gets a row.
  const storages = useMemo<StorageDef[]>(() => {
    const configured = configuredStorages(dashboardConfig.storages, devices);
    return configured.length > 0 ? configured : autoStorages(devices);
  }, [dashboardConfig.storages, devices]);
  const deviceIds = useMemo(() => [...new Set(storages.map((s) => s.deviceId))], [storages]);

  const storagesByDevice = useMemo<Record<string, StorageDef[]>>(() => {
    const out: Record<string, StorageDef[]> = {};
    for (const s of storages) {
      if (s.volumePath) (out[s.deviceId] ??= []).push(s);
    }
    return out;
  }, [storages]);

  const fieldRoots = useMemo(
    () => [
      ...new Set(
        storages
          .flatMap((s) => [s.volumePath, s.fullCapacityPath, s.percentPath])
          .filter((v): v is string => !!v)
          .map((path) => path.split(".")[0]),
      ),
    ],
    [storages],
  );
  const capacityFields = useMemo(
    () => [...new Set(storages.map((s) => s.volumePath).filter((v): v is string => !!v))],
    [storages],
  );

  const { aggregatesByAgent: allTagAggregatesByAgent, query: allTagAggregateQuery } =
    useMultiAgentAggregates<TagAggregate>(
      "tag_values",
      deviceIds,
      { liveUpdates: false },
    );

  const legacyMarkerByDevice = useMemo<Record<string, LegacyMarker>>(() => {
    const out: Record<string, LegacyMarker> = {};
    for (const storage of storages) {
      if (storage.configured) continue;
      const marker = legacyMarkerFromTagData(allTagAggregatesByAgent[storage.deviceId]?.data);
      if (marker) out[storage.deviceId] = marker;
    }
    return out;
  }, [storages, allTagAggregatesByAgent]);

  const { aggregatesByAgent, query: aggregateQuery } = useMultiAgentAggregates<TagAggregate>(
    "tag_values",
    deviceIds,
    { fields: fieldRoots },
  );

  // Published UI schema per device — used to read each reservoir's full volume
  // from the Vega volume gauge's range bounds.
  const { aggregatesByAgent: uiStateByAgent } = useMultiAgentAggregates<UiStateData>(
    "ui_state",
    deviceIds,
    { fields: ["state", "doover_legacy_bridge_at"] },
  );

  const legacyUiCapacityByDevice = useMemo<Record<string, LegacyUiCapacity>>(() => {
    const out: Record<string, LegacyUiCapacity> = {};
    for (const device of devices) {
      if (!legacyMarkerByDevice[device.id]) continue;
      out[device.id] = legacyCapacityFromUiState(uiStateByAgent[device.id]?.data);
    }
    return out;
  }, [devices, legacyMarkerByDevice, uiStateByAgent]);

  const fleetTop = useMemo(() => Date.now() + 60_000, []);
  const before = useMemo(() => generateSnowflakeIdAtTime(fleetTop), [fleetTop]);
  // Only the selected range is fetched; a longer range is a new query, read in
  // 7-day windows by the hook's autoPaginate.
  const after = useMemo(
    () => generateSnowflakeIdAtTime(fleetTop - rangeDays * DAY_MS),
    [fleetTop, rangeDays],
  );
  const maxPages = Math.ceil((rangeDays * DAY_MS) / WEEK_MS) * 4;
  const normalHistoryAgentIds = useMemo(() => Object.keys(storagesByDevice), [storagesByDevice]);
  const legacyHistoryAgentIds = useMemo(
    () => devices.filter((d) => legacyMarkerByDevice[d.id]).map((d) => d.id),
    [devices, legacyMarkerByDevice],
  );
  const historyQuery = useMultiAgentChannelMessages<ChannelMessage>(
    "tag_values",
    normalHistoryAgentIds,
    {
      initialBefore: before,
      after,
      agentMessageLimit: AGENT_MSG_LIMIT,
      fields: capacityFields,
      liveUpdates: false,
      autoPaginate: true,
      maxPages,
    },
  );
  const historyLoading =
    historyQuery.isFetching ||
    (historyQuery.hasNextPage && (historyQuery.data?.pages.length ?? 0) < maxPages);

  const legacyUiHistoryQuery = useMultiAgentChannelMessages<ChannelMessage>(
    "ui_state",
    legacyHistoryAgentIds,
    {
      initialBefore: before,
      agentMessageLimit: LEGACY_AGENT_MSG_LIMIT,
      fields: ["state", "doover_legacy_bridge_at"],
      liveUpdates: false,
    },
  );

  // Keyed by storage id: a device's message can carry several storages' tags.
  const messageHistoryByStorage = useMemo<Record<string, CapacityPoint[]>>(() => {
    const out: Record<string, CapacityPoint[]> = {};
    for (const message of historyQuery.messages ?? []) {
      const agentId = message.channel?.agent_id == null ? null : String(message.channel.agent_id);
      if (!agentId) continue;
      const t = toEpochMs(message.timestamp) ?? timestampFromSnowflake(message.id);
      if (t == null) continue;
      for (const storage of storagesByDevice[agentId] ?? []) {
        const value = resolveStorageNumber(message.data, storage.volumePath, storage);
        if (value != null) (out[storage.id] ??= []).push({ t, value });
      }
    }
    for (const id of Object.keys(out)) out[id] = collapseRepeats(out[id].sort((a, b) => a.t - b.t));
    return out;
  }, [historyQuery.messages, storagesByDevice]);

  const legacyMessageHistoryByDevice = useMemo<Record<string, CapacityPoint[]>>(() => {
    const out: Record<string, CapacityPoint[]> = {};
    for (const message of legacyUiHistoryQuery.messages ?? []) {
      const id = message.channel?.agent_id == null ? null : String(message.channel.agent_id);
      if (!id || !legacyMarkerByDevice[id]) continue;
      const value = legacyCapacityValueFromUiState(
        message.data,
        legacyUiCapacityByDevice[id]?.path ?? LEGACY_UI_VOLUME_PATH,
      );
      const t =
        legacyBridgeTimestamp(message.data) ??
        toEpochMs(message.timestamp) ??
        timestampFromSnowflake(message.id);
      if (value == null || t == null) continue;
      (out[id] ??= []).push({ t, value });
    }
    for (const id of Object.keys(out)) out[id].sort((a, b) => a.t - b.t);
    return out;
  }, [legacyUiHistoryQuery.messages, legacyMarkerByDevice, legacyUiCapacityByDevice]);

  const historyByStorage = useMemo<Record<string, CapacityPoint[]>>(() => {
    const out: Record<string, CapacityPoint[]> = {};
    // Legacy devices are only ever auto-detected, where storage id == device id.
    const ids = new Set([
      ...Object.keys(messageHistoryByStorage),
      ...Object.keys(legacyMessageHistoryByDevice),
    ]);
    for (const id of ids) {
      out[id] = mergeHistory(messageHistoryByStorage[id] ?? [], legacyMessageHistoryByDevice[id] ?? []);
    }
    return out;
  }, [messageHistoryByStorage, legacyMessageHistoryByDevice]);

  const rows = useMemo<DeviceRow[]>(() => {
    return storages.map((storage, index) => {
      const { deviceId, device, configured } = storage;
      const legacyMarker = configured ? null : legacyMarkerByDevice[deviceId] ?? null;
      const legacyUiCapacity = legacyUiCapacityByDevice[deviceId];
      const aggregate = aggregatesByAgent[deviceId];
      const uiStateAggregate = uiStateByAgent[deviceId];
      const current =
        resolveStorageNumber(aggregate?.data, storage.volumePath, storage) ??
        (legacyMarker ? legacyUiCapacity?.value ?? null : null);
      // The UI-gauge fallback only applies to auto-detected apps with a
      // capacity tag (Vega); percent-based apps' gauges top out at 100%, not
      // the tank volume.
      const fullCapacity =
        storage.fixedFullCapacity ??
        resolveStorageNumber(aggregate?.data, storage.fullCapacityPath, storage) ??
        derivedFullCapacity(current, resolveCapacityNumber(aggregate?.data, storage.percentPath)) ??
        (!configured && storage.fullCapacityPath
          ? fullVolumeFromUiState(uiStateAggregate?.data, storage.appKey)
          : null) ??
        (legacyMarker ? legacyUiCapacity?.fullCapacity ?? null : null);
      const history = historyByStorage[storage.id] ?? [];
      const lastHistoryPoint = history.length ? history[history.length - 1] : null;
      const lastUpdated =
        toEpochMs(aggregate?.last_updated) ??
        (legacyMarker
          ? legacyBridgeTimestamp(uiStateAggregate?.data) ?? toEpochMs(uiStateAggregate?.last_updated)
          : null) ??
        lastHistoryPoint?.t ??
        null;
      // Current level is a stored volume, so floor it at zero (a reading below
      // empty is meaningless); keep null distinct so "unknown" still shows "-".
      const rawCapacity = current ?? lastHistoryPoint?.value ?? null;
      // Configured storages fail silently otherwise: say whether the device
      // isn't readable or the tag path holds nothing.
      const problem =
        !configured || rawCapacity != null
          ? null
          : device == null
            ? "Device not permitted: add it under Devices in the dashboard config"
            : `No value at ${storage.volumePath}`;
      return {
        id: storage.id,
        deviceId,
        name: device?.name || deviceId,
        displayName: storage.displayName,
        deviceTypeName: device?.type?.name ?? null,
        chartColor: STACK_COLORS[index % STACK_COLORS.length],
        levelAppKey: storage.appKey,
        legacyMarkerValue: legacyMarker?.value ?? null,
        capacity: rawCapacity == null ? null : Math.max(0, rawCapacity),
        fullCapacity,
        lastUpdated,
        history,
        change: latestChange(filterPoints(history, rangeDays)),
        problem,
      };
    });
  }, [
    storages,
    legacyMarkerByDevice,
    legacyUiCapacityByDevice,
    aggregatesByAgent,
    uiStateByAgent,
    historyByStorage,
    rangeDays,
  ]);

  const farmSeries = useMemo(
    () => buildFarmSeries(rows, [], rangeDays, !historyLoading),
    [rows, rangeDays, historyLoading],
  );

  const [sortKey, setSortKey] = useState<SortKey>("fullCapacity");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const sortedRows = useMemo(() => sortRows(rows, sortKey, sortDir), [rows, sortKey, sortDir]);
  const onSort = (key: SortKey) => {
    if (key === sortKey) setSortDir((dir) => (dir === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const [detailId, setDetailId] = useState<string | null>(null);
  const detailRow = useMemo(
    () => rows.find((row) => row.id === detailId) ?? null,
    [rows, detailId],
  );

  const deepLinkApplied = useRef(false);
  useEffect(() => {
    if (deepLinkApplied.current || rows.length === 0) return;
    const id = new URLSearchParams(window.location.search).get("device");
    if (id && rows.some((row) => row.id === id)) setDetailId(id);
    deepLinkApplied.current = true;
  }, [rows]);

  const setDeviceParam = (id: string | null) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("device", id);
    else url.searchParams.delete("device");
    window.history.replaceState(window.history.state, "", url.toString());
  };
  const openDetail = (row: DeviceRow) => {
    setDetailId(row.id);
    setDeviceParam(row.id);
  };
  const closeDetail = () => {
    setDetailId(null);
    setDeviceParam(null);
  };
  const [fullscreen, setFullscreen] = useState(false);

  const handleExport = () => {
    void exportStoragesToExcel(rows, rangeDays, labels).catch((error) => {
      console.error("Failed to export storages to Excel", error);
    });
  };

  if (
    devicesLoading ||
    (deviceIds.length > 0 && (aggregateQuery.isLoading || allTagAggregateQuery.isLoading))
  ) {
    return <div className="water-dashboard water-empty">Loading devices...</div>;
  }

  return (
    <LabelsContext.Provider value={labels}>
      <div className="water-dashboard">
        <div className="water-header">
          <Summary rows={rows} farmSeries={farmSeries} />
          <div className="water-actions">
            <button
              className="water-button"
              type="button"
              onClick={handleExport}
              disabled={rows.length === 0}
              title="Export to Excel"
              aria-label="Export storages to Excel"
            >
              <Download size={14} />
            </button>
            <button
              className="water-button"
              type="button"
              onClick={() => setFullscreen(true)}
              title="Expand"
              aria-label="Open fullscreen dashboard"
            >
              <Maximize2 size={14} />
            </button>
          </div>
        </div>

        <FarmCapacityChart
          title={labels.title}
          rows={rows}
          days={rangeDays}
          onDaysChange={setRangeDays}
          scaleMode={scaleMode}
          onScaleModeChange={setScaleMode}
          emptyLabel={`No capacity history yet. ${NO_DEVICES_HINT}`}
          loading={historyLoading}
        />

        <DeviceTable
          rows={sortedRows}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={onSort}
          onOpen={openDetail}
        />

        <DeviceQuickView
          row={detailRow}
          days={rangeDays}
          historyLoading={historyLoading}
          onClose={closeDetail}
        />

        {fullscreen && (
          <FullscreenDialog
            rows={rows}
            tableRows={sortedRows}
            farmSeries={farmSeries}
            days={rangeDays}
            onDaysChange={setRangeDays}
            scaleMode={scaleMode}
            onScaleModeChange={setScaleMode}
            historyLoading={historyLoading}
            sortKey={sortKey}
            sortDir={sortDir}
            onSort={onSort}
            onOpen={openDetail}
            onClose={() => setFullscreen(false)}
          />
        )}
      </div>
    </LabelsContext.Provider>
  );
}

const WaterCapacityDashboardWidget = (props: any) => (
  <RemoteComponentWrapper>
    <WaterCapacityDashboardWidgetInner {...props} />
  </RemoteComponentWrapper>
);

export default WaterCapacityDashboardWidget;
