<template>
  <section class="spatial-readout" :class="{ held: target && target.trackingState !== 'measured', unavailable: !target, compact }" aria-label="目标测距与方向" :data-testid="compact ? 'map-spatial-readout' : 'spatial-readout'">
    <div class="readout-heading">
      <strong>测距与方向</strong>
      <span class="readout-state" :class="{ measured: target?.trackingState === 'measured', held: target && target.trackingState !== 'measured' }">{{ stateLabel }}</span>
    </div>
    <template v-if="target">
      <select v-if="targets.length > 1" :value="target.id" aria-label="测距目标" @change="emit('select-target', ($event.target as HTMLSelectElement).value)">
        <option v-for="item in targets" :key="item.id" :value="item.id">{{ item.label || item.id }}</option>
      </select>
      <strong v-else class="readout-target">{{ target.label || target.id }}</strong>
      <dl class="readout-values">
        <div><dt>{{ frame ? '地图等比斜距' : '斜距' }}</dt><dd>{{ (coordinates?.rangeMeters ?? target.rangeMeters).toFixed(1) }} <small>m</small></dd></div>
        <div><dt>方位角</dt><dd>{{ signedAngle(target.azimuthDeg) }}<small>°</small></dd></div>
        <div><dt>俯仰角</dt><dd>{{ signedAngle(target.elevationDeg) }}<small>°</small></dd></div>
      </dl>
      <p v-if="coordinates" class="coordinate-values">X {{ coordinates.x.toFixed(1) }} · Y {{ coordinates.y.toFixed(1) }} · Z {{ coordinates.z.toFixed(1) }} m</p>
      <p class="readout-note">{{ frame ? '双目斜距 ' + target.rangeMeters.toFixed(2) + ' m × ' + frame.scale.toFixed(2) + '；X 前 / Y 左 / Z 上' : '相对双目中点 · 正前方 0°，左 / 上为正' }}<span v-if="target.displayCompensated"> · 延迟补偿显示</span><span v-if="target.trackingState === 'predicted'"> · 短时运动预测</span><span v-else-if="target.trackingState === 'held'"> · 保持最后可信显示位置</span><span v-if="target.trackingState !== 'measured' && target.measurementAgeMs !== undefined"> · 距实测 {{ (target.measurementAgeMs / 1000).toFixed(1) }} s</span></p>
    </template>
    <p v-else class="readout-message" role="status">{{ unavailableMessage }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { SpatialStatus, SpatialTarget } from '@/types/camera-types';
import type { SceneConfig } from '@/types/monitor';
import { stereoCampusFrame, displayCoordinates } from '@/lib/stereo-campus-frame';
import { spatialDisplayTarget } from '@/lib/spatial-display';

const props = defineProps<{ spatial: SpatialStatus; detecting: boolean; connected: boolean; selectedTargetId?: string | null; sceneConfig?: SceneConfig; compact?: boolean }>();
const emit = defineEmits<{ (event: 'select-target', id: string): void }>();

function validTarget(target: SpatialTarget) {
  return target.quality === 'calibrated' && target.rangeMeters > 0 &&
    [target.x, target.y, target.z, target.rangeMeters, target.azimuthDeg, target.elevationDeg].every(Number.isFinite);
}
const targets = computed(() => props.detecting && props.connected && props.spatial.state === 'ready' ? props.spatial.targets.filter(validTarget).map(spatialDisplayTarget) : []);
const target = computed(() => targets.value.find(item => item.id === props.selectedTargetId) || targets.value[0]);
const frame = computed(() => props.sceneConfig ? stereoCampusFrame(props.sceneConfig, typeof props.spatial.diagnostics.baselineMeters === 'number' ? props.spatial.diagnostics.baselineMeters : undefined) : null);
const coordinates = computed(() => target.value && frame.value ? displayCoordinates(target.value, frame.value) : null);
const stateLabel = computed(() => {
  if (target.value) return target.value.trackingState === 'predicted' ? '短时预测' : target.value.trackingState === 'held' ? '短时保持' : '双目估测';
  if (!props.detecting) return '未开启检测';
  if (!props.connected) return '等待视频';
  if (props.spatial.state === 'uncalibrated') return '相机未标定';
  if (props.spatial.state === 'error') return '定位异常';
  return '等待有效定位';
});
const unavailableMessage = computed(() => {
  if (!props.detecting) return '开启检测后显示距离和方向。';
  if (!props.connected) return '等待 Camera1、Camera2 视频连接后恢复测距。';
  if (props.spatial.state === 'ready') return '当前定位数据不完整，等待下一组有效测量。';
  return props.spatial.message || '等待两路同时识别到同一目标，并通过双目标定校验。';
});
function signedAngle(value: number) {
  const rounded = Number(value.toFixed(1));
  return (rounded > 0 ? '+' : '') + rounded.toFixed(1);
}
</script>

<style scoped>
.spatial-readout{flex-shrink:0;display:flex;align-items:center;flex-wrap:wrap;gap:9px 22px;min-height:64px;margin:0 9px 7px;padding:9px 16px;border:1px solid #dbe5f1;border-radius:9px;background:#f7fbff;color:#23344b;font-size:13px}
.readout-heading{display:flex;align-items:center;gap:10px;white-space:nowrap}.readout-heading>strong{font-size:14px}.readout-state{font-size:11px;padding:3px 7px;border-radius:4px;background:#e9eef5;color:#65768d}.readout-state.measured{background:#e1f4eb;color:#21734e}.readout-state.held{background:#fff0cf;color:#91651e}
.readout-target{font-size:13px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.spatial-readout select{max-width:170px;font-size:12px;height:30px;padding:3px 7px}
.readout-values{display:flex;gap:26px;margin:0}.readout-values>div{display:flex;align-items:baseline;gap:9px;white-space:nowrap}.readout-values dt{color:#6a7c94;font-size:12px}.readout-values dd{margin:0;font-size:20px;line-height:1.2;font-weight:650;font-variant-numeric:tabular-nums}.readout-values small{font-size:12px;font-weight:400;color:#6a7c94}
.readout-note,.readout-message{margin:0;font-size:12px;color:#73839b;line-height:1.5}.readout-note{margin-left:auto}.readout-message{color:#6c7d92;overflow-wrap:anywhere}.spatial-readout.held{border-color:#e8d6ab}.spatial-readout.unavailable{background:#fafcff}
.coordinate-values{margin:0;color:#345d89;font-size:12px;font-variant-numeric:tabular-nums}.spatial-readout.compact{gap:7px 14px;padding:10px 12px;min-height:0;background:#fffffff2;box-shadow:0 2px 8px #233b5a13}.compact .readout-heading{width:100%;justify-content:space-between}.compact .readout-values{gap:15px;flex-wrap:wrap}.compact .readout-values>div{gap:6px}.compact .readout-values dd{font-size:17px}.compact .readout-values dt{font-size:11px}.compact .readout-note,.compact .coordinate-values{width:100%;margin-left:0;font-size:11px}.compact .readout-message{font-size:12px}
@media(max-width:1200px){.spatial-readout{gap:6px 17px;padding:8px 12px;min-height:62px}.readout-values{gap:19px}.readout-note{width:100%;margin-left:0;font-size:11px}.readout-values dd{font-size:18px}}
@media(max-width:720px){.spatial-readout{margin:0 6px 6px;gap:8px 12px}.readout-values{gap:16px}.readout-values>div{gap:6px}.readout-message{width:100%}}
</style>
