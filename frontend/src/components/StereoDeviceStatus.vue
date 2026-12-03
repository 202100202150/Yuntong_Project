<template>
  <div v-if="active" class="stereo-devices">
    <div class="status-heading">
      <div class="status-counts">
        <span>已接入 <strong>{{ devices.length }}</strong></span>
        <span>在线 <strong>{{ onlineCount }}</strong></span>
        <span>离线 <strong>{{ devices.length - onlineCount }}</strong></span>
      </div>
      <button type="button" class="btn" :disabled="refreshing" @click="refresh">
        <RefreshCw :size="16" />{{ refreshing ? '正在刷新…' : '刷新状态' }}
      </button>
    </div>
    <p v-if="monitor.error" class="error-banner" role="alert">{{ monitor.error }}</p>
    <div v-if="devices.length" class="device-table">
      <table>
        <thead>
          <tr><th scope="col">设备</th><th scope="col">状态</th><th scope="col">解码分辨率</th><th scope="col">解码帧率</th><th scope="col">端口延迟</th><th scope="col">视频源</th></tr>
        </thead>
        <tbody>
          <tr v-for="device in devices" :key="device.id" :class="{ selected: selected?.id === device.id }">
            <th scope="row">
              <button type="button" class="device-select" :aria-pressed="selected?.id === device.id" @click="selectedId = device.id">
                <strong>{{ device.code }}</strong> {{ deviceLabel(device) }}
              </button>
            </th>
            <td><span :class="{ online: online(device.id) }">{{ stateLabel(device.id) }}</span></td>
            <td>{{ resolution(device.id) }}</td>
            <td>{{ fps(runtime(device.id).decodeFps) }}</td>
            <td>{{ latencyLabel(latestSample(device)) }}</td>
            <td>RTSP</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else-if="!monitor.error" class="dialog-note">{{ refreshing || !monitor.loaded ? '正在读取设备状态…' : '暂无双目设备配置' }}</p>

    <section v-if="selected" class="device-inspector" :aria-label="selected.code + ' 运行状态'">
      <header>
        <h3>{{ selected.code }} <span>{{ deviceLabel(selected) }}</span></h3>
        <div class="device-actions" v-if="auth.can('devices')">
          <button type="button" class="btn" :disabled="!!testingId || !selected.host" @click="testPort(selected)">
            {{ testingId === selected.id ? '测试中…' : '测试端口' }}
          </button>
          <button type="button" class="btn" @click="$emit('edit', selected.id)">编辑配置</button>
        </div>
      </header>
      <DevicePreview :key="selected.id" :camera-id="selected.id" :label="selected.label" />
      <dl class="device-facts">
        <div><dt>设备地址</dt><dd>{{ selected.host || '未配置' }}</dd></div>
        <div><dt>视频通道</dt><dd>{{ selected.channel }} · {{ selected.stream === 'sub' ? '子码流' : '主码流' }}</dd></div>
        <div><dt>预览帧率</dt><dd>{{ fps(runtime(selected.id).previewFps) }}</dd></div>
        <div><dt>检测帧率</dt><dd>{{ fps(runtime(selected.id).detectionFps) }}</dd></div>
        <div><dt>重连次数</dt><dd>{{ runtime(selected.id).reconnects }}</dd></div>
        <div><dt>诊断信息</dt><dd>{{ runtime(selected.id).error || stateLabel(selected.id) }}</dd></div>
      </dl>
      <section class="connection-quality" :aria-label="selected.code + ' 连接质量'">
        <header><h3>连接质量</h3><span>端口延迟（ms）</span></header>
        <ol v-if="currentSamples.length" class="latency-chart" aria-label="最近最多 20 次成功采样">
          <li v-for="(sample, index) in currentSamples" :key="index" :title="latencyLabel(sample)">
            <span class="latency-bar" :style="{ height: barHeight(sample) }"></span>
            <span class="latency-reading">{{ latencyLabel(sample) }}</span>
          </li>
        </ol>
        <p v-else class="chart-empty">尚无连通性采样</p>
        <p class="dialog-note">端口测试仅验证 TCP 连通性。成功后记录最近 20 次延迟。</p>
        <p v-if="portResults[endpointKey(selected)]" class="port-result" role="status">{{ portResults[endpointKey(selected)] }}</p>
      </section>
    </section>
    <p class="dialog-note">双目定位依赖 Camera1、Camera2 同时在线。修改相机连接后请核对实时画面与定位状态。</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RefreshCw } from 'lucide-vue-next';
import { http } from '@/api/http';
import { errorMessage } from '@/lib/product-format';
import { useAuthStore } from '@/stores/auth';
import { useCameraStore } from '@/stores/camera';
import { useMonitorStore } from '@/stores/monitor';
import type { CameraId } from '@/types/camera-types';
import type { MonitorDevice } from '@/types/monitor';
import DevicePreview from './DevicePreview.vue';

type StereoDevice = MonitorDevice & { id: CameraId };
interface PortTest { connected: boolean; latencyMs: number | null }

const props = defineProps<{ active: boolean }>();
defineEmits<{ edit: [id: string] }>();
const auth = useAuthStore();
const camera = useCameraStore();
const monitor = useMonitorStore();
const selectedId = ref<CameraId>('camera1');
const refreshing = ref(false);
const testingId = ref<CameraId | null>(null);
const samples = ref<Record<string, number[]>>({});
const portResults = ref<Record<string, string>>({});
const devices = computed(() => monitor.devices.filter((device): device is StereoDevice =>
  device.id === 'camera1' || device.id === 'camera2',
));
const selected = computed(() => devices.value.find(device => device.id === selectedId.value) ?? devices.value[0]);
const onlineCount = computed(() => devices.value.filter(device => online(device.id)).length);
const currentSamples = computed(() => selected.value ? samples.value[endpointKey(selected.value)] ?? [] : []);
const chartMax = computed(() => Math.max(10, ...currentSamples.value));

function runtime(id: CameraId) {
  return camera.status.cameras[id];
}

function online(id: CameraId) {
  const state = runtime(id);
  return camera.status.serviceState === 'ready' && state.state === 'streaming' && state.frameAvailable;
}

function stateLabel(id: CameraId) {
  const state = runtime(id).state;
  if (online(id)) return '在线';
  if (state === 'reconnecting') return '正在重连';
  if (state === 'starting' || state === 'connecting' || state === 'streaming') return '等待画面';
  return '离线';
}

function deviceLabel(device: StereoDevice) {
  return device.label.replace(/^(?:Camera|C)\d+(?:\s+|$)/i, '') || '摄像机';
}

function resolution(id: CameraId) {
  const { width, height } = runtime(id);
  return width > 0 && height > 0 ? width + ' × ' + height : '—';
}

function fps(value: number) {
  return Number.isFinite(value) ? value.toFixed(1) + ' FPS' : '—';
}

function latencyLabel(value?: number) {
  return value === undefined ? '—' : value + ' ms';
}

function endpointKey(device: StereoDevice) {
  return JSON.stringify([device.id, device.host, device.port]);
}

function latestSample(device: StereoDevice) {
  return samples.value[endpointKey(device)]?.at(-1);
}

function barHeight(value: number) {
  return Math.max(3, value / chartMax.value * 100) + '%';
}

async function refresh() {
  if (!props.active || refreshing.value) return;
  refreshing.value = true;
  try {
    await Promise.all([monitor.refresh(), camera.refreshStatus()]);
  } finally {
    refreshing.value = false;
  }
}

async function testPort(device: StereoDevice) {
  if (!props.active || !auth.can('devices') || !device.host || testingId.value) return;
  const key = endpointKey(device);
  testingId.value = device.id;
  portResults.value[key] = '';
  try {
    const { data } = await http.post<PortTest>('/monitor/devices/' + encodeURIComponent(device.id) + '/test');
    if (data.connected && data.latencyMs !== null && Number.isFinite(data.latencyMs)) {
      samples.value[key] = [...(samples.value[key] ?? []), data.latencyMs].slice(-20);
      portResults.value[key] = 'RTSP 端口可达 · ' + latencyLabel(data.latencyMs);
    } else {
      portResults.value[key] = data.connected ? 'RTSP 端口可达' : 'RTSP 端口不可达，请检查设备地址和网络。';
    }
  } catch (error) {
    portResults.value[key] = errorMessage(error);
  } finally {
    testingId.value = null;
  }
}

watch(() => props.active, value => {
  if (value) void refresh();
}, { immediate: true });
</script>

<style scoped>
.stereo-devices {
  display: grid;
  gap: 18px;
}

.stereo-devices :is(h3, p) {
  margin: 0;
}

.status-heading, .device-inspector > header, .connection-quality > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
}

.status-counts, .device-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 18px;
}

.status-counts, .connection-quality header span {
  color: var(--muted);
  font-size: 13px;
}

.status-counts strong {
  color: var(--ink);
}

.device-table {
  overflow-x: auto;
  border: 1px solid var(--border-color);
  border-radius: 10px;
}

.device-table table {
  border-collapse: collapse;
  width: 100%;
  font-size: 13px;
}

.device-table th, .device-table td {
  padding: 10px 12px;
  text-align: left;
  white-space: nowrap;
}

.device-table thead, .device-table .selected {
  background: #edf4fd;
}

.device-table tbody tr + tr {
  border-top: 1px solid var(--border-color);
}

.device-select {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
  padding: 0;
}

.device-select[aria-pressed="true"], .device-select:hover {
  color: #1265f1;
}

.device-select strong {
  margin-inline-end: 6px;
}

.online {
  color: #18764f;
}

.device-inspector {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: start;
  gap: 14px 20px;
}

.device-inspector > header, .connection-quality {
  grid-column: 1 / -1;
}

.device-inspector h3 {
  font-size: 15px;
}

.device-inspector h3 span {
  font-weight: 400;
}

.device-inspector :deep(.device-preview) {
  min-height: 150px;
}

.device-inspector :deep(.device-preview .product-empty) {
  min-height: 150px;
}

.device-facts {
  display: grid;
  gap: 8px;
  margin: 0;
  font-size: 13px;
}

.device-facts div {
  display: grid;
  grid-template-columns: minmax(5rem, 0.6fr) minmax(0, 1fr);
  align-items: baseline;
  gap: 8px 12px;
  padding-block: 6px;
  border-bottom: 1px solid var(--border-color);
}

.device-facts dt {
  color: var(--muted);
}

.device-facts dd {
  overflow-wrap: anywhere;
  margin: 0;
}

.connection-quality {
  display: grid;
  gap: 10px;
}

.latency-chart, .chart-empty {
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: #f3f7fc;
  color: var(--muted);
  font-size: 13px;
}

.chart-empty {
  padding: 20px;
  text-align: center;
}

.latency-chart {
  display: flex;
  align-items: stretch;
  gap: 4px;
  margin: 0;
  padding: 8px 12px;
  height: 72px;
  list-style: none;
}

.latency-chart li {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-end;
}

.latency-bar {
  display: block;
  width: min(100%, 32px);
  border-radius: 3px 3px 0 0;
  background: #1671ff;
}

.latency-reading {
  position: absolute;
  width: 1px;
  height: 1px;
  clip-path: inset(50%);
  overflow: hidden;
}

@media (max-width: 660px) {
  .device-inspector {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
