<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  CalendarDays, CheckCircle2, Clock3, CreditCard, AlertTriangle,
  Server, WifiOff, Utensils, LoaderCircle, ClockAlert,
} from 'lucide-vue-next';

type Phase = 'idle' | 'loading' | 'success' | 'not-found' | 'error' | 'unknown' | 'closed' | 'unavailable';
type Health = 'checking' | 'online' | 'offline';
type ServiceState = 'checking' | 'open' | 'closed' | 'unavailable';

interface User { fio: string; tabnum: string }
interface MealPeriod { name: string; from: string; to: string }
interface ServiceStatus { isOpen: boolean; period: MealPeriod | null }
interface RegisterResponse {
  success: boolean;
  user: User;
  registeredAt?: string;
  period?: MealPeriod | null;
}

// Один origin для Vue + NestJS в Electron. В разработке прокси Vite.
const API_URL = String(import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const CARD_LENGTH = Number(import.meta.env.VITE_SCAN_LENGTH || 10);
const SCAN_PAUSE_MS = 180;
const debugMode = new URLSearchParams(location.search).get('debug') === '1';

const phase = ref<Phase>('unavailable');
const health = ref<Health>('checking');
const serviceState = ref<ServiceState>('checking');
const activePeriod = ref<MealPeriod | null>(null);
const employee = ref<User | null>(null);
const statusDetail = ref('');
const registeredAt = ref<string | null>(null);
const now = ref(new Date());
const debugTabnum = ref('');

const clock = computed(() => new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit', minute: '2-digit', hour12: false,
}).format(now.value));
const today = computed(() => {
  const date = new Intl.DateTimeFormat('ru-RU', {
    weekday: 'short', day: 'numeric', month: 'long',
  }).format(now.value);
  return date.charAt(0).toUpperCase() + date.slice(1);
});

// Время подтверждённой записи отображается в часовом поясе компьютера терминала.
const registrationTime = computed(() => {
  if (!registeredAt.value) return '';
  const date = new Date(registeredAt.value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
});
const periodDescription = computed(() => {
  const p = activePeriod.value;
  return p ? [p.name, `${p.from}–${p.to}`].filter(Boolean).join(' · ') : '';
});

const headline = computed(() => {
  if (phase.value === 'success') return employee.value?.fio || 'Питание зарегистрировано';
  if (phase.value === 'loading') return 'Проверяем карту…';
  if (phase.value === 'not-found') return 'Сотрудник не найден';
  if (phase.value === 'unknown') return 'Проверьте регистрацию';
  if (phase.value === 'error') return 'Ошибка регистрации';
  if (phase.value === 'closed') return 'Не обслуживается';
  if (phase.value === 'unavailable') return health.value === 'offline' ? 'Нет связи с сервером' : 'Проверка расписания';
  return 'Приложите карту';
});
const subtitle = computed(() => {
  if (phase.value === 'success') return 'Питание зарегистрировано';
  if (phase.value === 'loading') return 'Запрос отправлен на сервер';
  if (phase.value === 'not-found') return 'Обратитесь к ответственному сотруднику';
  if (phase.value === 'unknown') return statusDetail.value || 'Не удалось установить результат записи';
  if (phase.value === 'error') return statusDetail.value || 'Попробуйте позже';
  if (phase.value === 'closed') return 'Сейчас питание не выдаётся';
  if (phase.value === 'unavailable') return serviceState.value === 'checking'
    ? 'Получаем разрешённое время питания…'
    : 'Регистрация приостановлена до проверки расписания';
  return periodDescription.value || 'Ожидание сотрудника…';
});

let buffer = '';
let lastKeyTime = 0;
let scanTimer: ReturnType<typeof setTimeout> | undefined;
let resetTimer: ReturnType<typeof setTimeout> | undefined;
let clockTimer: ReturnType<typeof setInterval> | undefined;
let healthTimer: ReturnType<typeof setInterval> | undefined;
let serviceTimer: ReturnType<typeof setInterval> | undefined;
let audioContext: AudioContext | undefined;
let scanning = false;
let serviceRequestInProgress = false;
let isMounted = false;

// Подготавливаем аудио на реальном вводе клавиатуры — браузер может блокировать
// автоматическое воспроизведение до пользовательского действия.
function prepareAudio() {
  try {
    audioContext ||= new AudioContext();
    if (audioContext.state === 'suspended') void audioContext.resume();
  } catch { /* Звук необязателен */ }
}
function beep(ok: boolean) {
  if (!audioContext || audioContext.state !== 'running') return;
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.value = ok ? 780 : 240;
  gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.09, audioContext.currentTime + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.18);
  oscillator.connect(gain).connect(audioContext.destination);
  oscillator.start();
  oscillator.stop(audioContext.currentTime + 0.2);
}

// Не затираем сообщения об успехе или ошибке фоновым опросом расписания.
function syncIdleScreen() {
  if (scanning || !['idle', 'closed', 'unavailable'].includes(phase.value)) return;
  phase.value = serviceState.value === 'open' ? 'idle'
    : serviceState.value === 'closed' ? 'closed' : 'unavailable';
}

function scheduleIdle() {
  clearTimeout(resetTimer);
  resetTimer = setTimeout(() => {
    if (scanning) return;
    employee.value = null;
    registeredAt.value = null;
    statusDetail.value = '';
    phase.value = 'idle';
    syncIdleScreen();
  }, phase.value === 'unknown' ? 8500 : 4500);
}

async function checkHealth() {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(`${API_URL}/firebird/health`, {
        signal: controller.signal, cache: 'no-store',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload: unknown = await response.json();
      // Предполагаем { status: 'ok' } от эндпоинта, проверяющего сам Firebird.
      if (!payload || typeof payload !== 'object' || !('status' in payload) || payload.status !== 'ok') {
        throw new Error('Некорректный ответ health');
      }
      health.value = 'online';
    } finally { clearTimeout(timeout); }
  } catch { health.value = 'offline'; }
}

// GET /food/status возвращает { isOpen: boolean, period: {name,from,to}|null }.
// При ошибке соединения или неверном ответе запрещаем POST, а не считаем время открытым.
async function checkServiceStatus() {
  if (serviceRequestInProgress) return;
  serviceRequestInProgress = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(`${API_URL}/food/status`, {
      signal: controller.signal, cache: 'no-store',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !('isOpen' in data) ||
        typeof data.isOpen !== 'boolean') {
      throw new Error('Некорректный ответ расписания');
    }
    const result = data as ServiceStatus;
    if (!isMounted) return;
    serviceState.value = result.isOpen ? 'open' : 'closed';
    activePeriod.value = result.isOpen && result.period &&
      typeof result.period.name === 'string' &&
      typeof result.period.from === 'string' &&
      typeof result.period.to === 'string' ? result.period : null;
    syncIdleScreen();
  } catch {
    if (!isMounted) return;
    serviceState.value = 'unavailable';
    activePeriod.value = null;
    syncIdleScreen();
  } finally {
    clearTimeout(timeout);
    serviceRequestInProgress = false;
  }
}

async function register(tabnum: string) {
  if (scanning) return;
  if (serviceState.value !== 'open') {
    syncIdleScreen();
    return;
  }
  const cleaned = tabnum.trim();
  if (!/^\d{1,32}$/.test(cleaned)) {
    phase.value = 'error';
    statusDetail.value = 'Некорректный номер карты';
    beep(false);
    scheduleIdle();
    return;
  }
  scanning = true;
  clearTimeout(resetTimer);
  phase.value = 'loading';
  employee.value = null;
  registeredAt.value = null;
  statusDetail.value = '';

  try {
    // Не повторяем POST автоматически: при сбое сети запись могла сохраниться.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let response: Response;
    try {
      response = await fetch(`${API_URL}/food/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabnum: cleaned }),
        signal: controller.signal,
      });
    } finally { clearTimeout(timeout); }

    if (response.status === 403) {
      serviceState.value = 'closed';
      activePeriod.value = null;
      phase.value = 'closed';
      beep(false);
      return;
    }
    if (response.status === 404) {
      phase.value = 'not-found';
      beep(false);
      return;
    }
    if (!response.ok) {
      let message = `Сервер ответил: ${response.status}`;
      if (response.status === 409) message = 'Питание уже зарегистрировано';
      if (response.status === 503) message = 'Сервер временно недоступен';
      phase.value = 'error';
      statusDetail.value = message;
      beep(false);
      return;
    }
    const data = await response.json() as RegisterResponse;
    if (data.success !== true || typeof data.user?.fio !== 'string') {
      throw new Error('Некорректный ответ сервера');
    }
    employee.value = data.user;
    registeredAt.value = data.registeredAt ?? null;
    phase.value = 'success';
    health.value = 'online';
    beep(true);
  } catch {
    // Не знаем, выполнил ли сервер COMMIT до обрыва соединения.
    phase.value = 'unknown';
    statusDetail.value = 'Нет подтверждения от сервера. Не прикладывайте карту повторно без проверки.';
    void checkHealth();
    beep(false);
  } finally {
    scanning = false;
    scheduleIdle();
  }
}

function submitBuffer() {
  clearTimeout(scanTimer);
  const value = buffer;
  buffer = '';
  if (value && serviceState.value === 'open') void register(value);
}

function onKeydown(event: KeyboardEvent) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.repeat) return;
  const target = event.target;
  // В debug-режиме разрешаем вводить номер в тестовое поле.
  if (target instanceof HTMLElement && target.closest('input, textarea, [contenteditable="true"]')) return;
  prepareAudio();

  if (event.key === 'Enter') {
    if (buffer) {
      event.preventDefault();
      submitBuffer();
    }
    return;
  }
  if (!/^\d$/.test(event.key)) return;
  event.preventDefault();
  // Не принимаем сканирование при закрытом/неизвестном расписании.
  if (serviceState.value !== 'open' || scanning) {
    buffer = '';
    clearTimeout(scanTimer);
    return;
  }
  const time = performance.now();
  if (time - lastKeyTime > 400) buffer = '';
  lastKeyTime = time;
  if (scanning) return;
  buffer += event.key;
  clearTimeout(scanTimer);
  // Без Enter завершаем только сканирование ожидаемой длины.
  if (CARD_LENGTH > 0 && buffer.length === CARD_LENGTH) {
    scanTimer = setTimeout(submitBuffer, SCAN_PAUSE_MS);
  }
  if (buffer.length > 32) buffer = '';
}

onMounted(() => {
  isMounted = true;
  clockTimer = setInterval(() => { now.value = new Date(); }, 1000);
  void checkHealth();
  void checkServiceStatus();
  healthTimer = setInterval(() => { void checkHealth(); }, 10000);
  serviceTimer = setInterval(() => { void checkServiceStatus(); }, 10000);
  window.addEventListener('keydown', onKeydown, true);
});
onUnmounted(() => {
  isMounted = false;
  clearTimeout(scanTimer);
  clearTimeout(resetTimer);
  clearInterval(clockTimer);
  clearInterval(healthTimer);
  clearInterval(serviceTimer);
  window.removeEventListener('keydown', onKeydown, true);
  if (audioContext) void audioContext.close();
});
</script>

<template>
  <div class="terminal-shell" :class="`state-${phase}`">
    <div class="corner-accent" aria-hidden="true"></div>
    <header class="topbar">
      <div class="brand-symbol" aria-label="Терминал питания"><Utensils :size="26" :stroke-width="2.5" /></div>
      <div class="connection" :class="health" role="status" aria-live="polite">
        <span class="status-dot" aria-hidden="true"></span>
        <span v-if="health === 'online'">Подключено к серверу</span>
        <span v-else-if="health === 'checking'">Проверка соединения</span>
        <span v-else>Нет связи с сервером</span>
      </div>
    </header>

    <main class="content">
      <section class="registration-panel" :class="phase" aria-live="polite" aria-atomic="true">
        <div class="panel-icon">
          <LoaderCircle v-if="phase === 'loading' || (phase === 'unavailable' && serviceState === 'checking')" class="spin" :size="56" :stroke-width="1.9" />
          <CheckCircle2 v-else-if="phase === 'success'" :size="62" :stroke-width="1.8" />
          <ClockAlert v-else-if="phase === 'closed'" :size="62" :stroke-width="1.8" />
          <WifiOff v-else-if="phase === 'unavailable'" :size="60" :stroke-width="1.8" />
          <AlertTriangle v-else-if="phase === 'error' || phase === 'unknown' || phase === 'not-found'" :size="60" :stroke-width="1.8" />
          <CreditCard v-else :size="64" :stroke-width="1.8" />
        </div>
        <h1>{{ headline }}</h1>
        <p>{{ subtitle }}</p>
        <span v-if="phase === 'success' && employee" class="employee-number">Табельный № {{ employee.tabnum }}</span>
        <span v-if="phase === 'success' && registrationTime" class="registration-time">Зарегистрировано в {{ registrationTime }}</span>
        <span v-if="phase === 'idle' && periodDescription" class="period-pill">{{ periodDescription }}</span>
        <div class="panel-bar" aria-hidden="true"></div>
      </section>
    </main>

    <footer class="footer">
      <div class="time-date">
        <div class="time"><Clock3 :size="28" :stroke-width="1.7" /> <strong>{{ clock }}</strong></div>
        <div class="footer-divider" aria-hidden="true"></div>
        <div class="date"><CalendarDays :size="26" :stroke-width="1.7" /> <span>{{ today }}</span></div>
      </div>
      <span class="footer-hint"><Server :size="16" /> Терминал регистрации</span>
    </footer>

    <form v-if="debugMode" class="debug-panel" @submit.prevent="prepareAudio(); register(debugTabnum)">
      <label for="debug-tab">Тестовый ввод (только ?debug=1)</label>
      <input id="debug-tab" v-model="debugTabnum" type="text" inputmode="numeric" placeholder="Табельный номер" />
      <button type="submit" :disabled="scanning || serviceState !== 'open'">Отправить</button>
    </form>
  </div>
</template>
