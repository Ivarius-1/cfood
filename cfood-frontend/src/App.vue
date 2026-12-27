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
  success?: boolean;
  duplicate?: boolean;
  message?: string;
  user?: User | null;
  registeredAt?: string;
  period?: MealPeriod | null;
}

// Один origin для Vue + NestJS в Electron. В разработке прокси Vite.
const API_URL = String(import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const CARD_LENGTH = Number(import.meta.env.VITE_SCAN_LENGTH || 10);
const SCAN_PAUSE_MS = 180;
// Одна и та же карта не должна запускать регистрацию чаще одного раза в 5 секунд.
// Отсчёт начинается после окончания запроса, чтобы медленный ответ не снял защиту.
const CARD_COOLDOWN_MS = 5000;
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
// Количество подтверждённых регистраций за текущий запуск приложения.
// В отличие от старого CFOOD не загружаем количество за весь день из БД.
const acceptedCount = ref(0);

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
let lastClosedSignalAt = 0;
let scanning = false;
let serviceRequestInProgress = false;
let isMounted = false;

// Значения живут только до перезапуска фронтенда.
// Номер для сравнения нормализуем так же, как при поиске карты в NestJS.
const recentCardAttempts = new Map<string, number>();
const cardsInFlight = new Set<string>();

function normalizeCardKey(value: string): string {
  return value.trim().replace(/^0+(?=\d)/, '');
}

function isRepeatScan(value: string): boolean {
  const key = normalizeCardKey(value);
  if (cardsInFlight.has(key)) return true;
  const last = recentCardAttempts.get(key);
  return last !== undefined && Date.now() - last < CARD_COOLDOWN_MS;
}

function rememberScan(value: string): void {
  const key = normalizeCardKey(value);
  // Ограничиваем размер таблицы, чтобы терминал мог работать неделями.
  recentCardAttempts.delete(key);
  recentCardAttempts.set(key, Date.now());
  if (recentCardAttempts.size > 200) {
    const oldest = recentCardAttempts.keys().next().value;
    if (oldest !== undefined) recentCardAttempts.delete(oldest);
  }
}

// Два отчётливых звуковых сигнала без MP3/WAV:
// подтверждённое питание — два высоких коротких писка, отказ — два низких.
// Отсутствие подтверждения — три нейтральных предупреждающих писка.
// Звук запускается только по результату регистрации, не при запросах /health или /food/status.
type SoundKind = 'accepted' | 'rejected' | 'uncertain';

// Вызываем при вводе карты или нажатии кнопки — Electron/Chromium
// может запретить Web Audio до первого пользовательского действия.
function prepareAudio() {
  try {
    audioContext ??= new AudioContext();
    if (audioContext.state === 'suspended') {
      void audioContext.resume().catch(() => undefined);
    }
  } catch {
    // Терминал остаётся работоспособным даже без аудиоустройства.
  }
}

function playSound(kind: SoundKind) {
  const ctx = audioContext;
  if (!ctx || ctx.state !== 'running') return;

  // Фиксируем уже проверенный AudioContext для вложенной функции tone().
  // Иначе vue-tsc считает, что замкнутый ctx может быть undefined.
  const soundContext: AudioContext = ctx;

  function tone(offset: number, duration: number, frequency: number, volume: number, wave: OscillatorType) {
    const at = soundContext.currentTime + 0.015 + offset;
    const oscillator = soundContext.createOscillator();
    const envelope = soundContext.createGain();
    oscillator.type = wave;
    oscillator.frequency.setValueAtTime(frequency, at);
    // Плавные фронты без щелчков, небольшая громкость для помещения столовой.
    envelope.gain.setValueAtTime(0.0001, at);
    envelope.gain.exponentialRampToValueAtTime(volume, at + 0.012);
    envelope.gain.setValueAtTime(volume, at + duration - 0.03);
    envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    oscillator.connect(envelope);
    envelope.connect(soundContext.destination);
    oscillator.start(at);
    oscillator.stop(at + duration + 0.01);
  }

  try {
    if (kind === 'accepted') {
      tone(0, 0.10, 880, 0.065, 'sine');
      tone(0.16, 0.13, 1175, 0.065, 'sine');
    } else if (kind === 'rejected') {
      tone(0, 0.17, 350, 0.075, 'triangle');
      tone(0.23, 0.20, 260, 0.075, 'triangle');
    } else {
      tone(0, 0.10, 540, 0.05, 'sine');
      tone(0.16, 0.10, 540, 0.05, 'sine');
      tone(0.32, 0.10, 540, 0.05, 'sine');
    }
  } catch {
    // Сбой воспроизведения не должен влиять на сохранение данных в Firebird.
  }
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
      // Поддерживаем оба варианта маршрута из наших сборок NestJS.
      // Исходный FirebirdController использует /firebird/health.
      let response = await fetch(`${API_URL}/firebird/health`, {
        signal: controller.signal, cache: 'no-store',
      });
      if (response.status === 404) {
        response = await fetch(`${API_URL}/health`, {
          signal: controller.signal, cache: 'no-store',
        });
      }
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

async function register(cardNumber: string) {
  if (scanning) return;
  if (serviceState.value !== 'open') {
    syncIdleScreen();
    return;
  }
  const cleaned = cardNumber.trim();
  if (!/^\d{1,32}$/.test(cleaned)) {
    phase.value = 'error';
    statusDetail.value = 'Некорректный номер карты';
    playSound('rejected');
    scheduleIdle();
    return;
  }

  // Не меняем экран, счётчик и не издаём сигнал при повторном сканировании.
  if (isRepeatScan(cleaned)) return;

  const cardKey = normalizeCardKey(cleaned);
  cardsInFlight.add(cardKey);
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
        body: JSON.stringify({ cardNumber: cleaned }),
        signal: controller.signal,
      });
    } finally { clearTimeout(timeout); }

    // Бэкенд может отклонять дубли как HTTP 409.
    // Такое событие не считается новой выдачей питания и не должно пищать.
    if (response.status === 409) {
      phase.value = 'idle';
      syncIdleScreen();
      return;
    }
    if (response.status === 403) {
      serviceState.value = 'closed';
      activePeriod.value = null;
      phase.value = 'closed';
      playSound('rejected');
      return;
    }
    if (response.status === 404) {
      phase.value = 'not-found';
      playSound('rejected');
      return;
    }
    if (!response.ok) {
      let message = `Сервер ответил: ${response.status}`;
      if (response.status === 503) message = 'Сервер временно недоступен';
      phase.value = 'error';
      statusDetail.value = message;
      playSound('rejected');
      return;
    }
    const data = await response.json() as RegisterResponse;
    // Допускаем также HTTP 200 { success: false, duplicate: true }.
    if (data.duplicate === true) {
      phase.value = 'idle';
      syncIdleScreen();
      return;
    }
    if (data.success !== true || typeof data.user?.fio !== 'string') {
        phase.value = 'error';
        statusDetail.value = 'Сервер вернул некорректный результат';
        playSound('rejected');
        return;
    }
    employee.value = data.user;
    registeredAt.value = data.registeredAt ?? null;
    phase.value = 'success';
    health.value = 'online';
    // Увеличиваем счётчик только после подтверждения успешного INSERT сервером.
    acceptedCount.value += 1;
    playSound('accepted');
  } catch {
    // Не знаем, выполнил ли сервер COMMIT до обрыва соединения.
    phase.value = 'unknown';
    statusDetail.value = 'Нет подтверждения от сервера. Не прикладывайте карту повторно без проверки.';
    void checkHealth();
    playSound('uncertain');
  } finally {
    // Защита действует и после ответа: повторные коды от считывателя
    // в следующие пять секунд не создадут ещё один POST.
    cardsInFlight.delete(cardKey);
    rememberScan(cardKey);
    scanning = false;
    scheduleIdle();
  }
}

function submitBuffer() {
  clearTimeout(scanTimer);
  const value = buffer;
  buffer = '';
  if (!value) return;

  if (serviceState.value !== 'open') {
    // Вне периода тоже игнорируем повторы одной карты без дополнительных писков.
    if (isRepeatScan(value)) return;
    rememberScan(value);
    const time = Date.now();
    if (time - lastClosedSignalAt > 800) {
      playSound('rejected');
      lastClosedSignalAt = time;
    }
    syncIdleScreen();
    return;
  }

  void register(value);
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
  // При закрытом обслуживании собираем только идентификатор карты:
  // после завершения сканирования дадим один сигнал отказа, но POST не отправим.
  if (scanning) {
    buffer = '';
    clearTimeout(scanTimer);
    return;
  }
  const time = performance.now();
  if (time - lastKeyTime > 400) buffer = '';
  lastKeyTime = time;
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
      <div class="session-counter" role="status" aria-live="polite" aria-label="Количество зарегистрированных питаний с момента запуска">
        <div class="session-counter-icon" aria-hidden="true"><CheckCircle2 :size="25" :stroke-width="2" /></div>
        <div class="session-counter-label">
          <span>Выдано питаний</span>
          <small>с запуска терминала</small>
        </div>
        <strong class="session-counter-value">{{ acceptedCount }}</strong>
      </div>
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
      <input id="debug-tab" v-model="debugTabnum" type="text" inputmode="numeric" placeholder="Номер карты" />
      <button type="submit" :disabled="scanning || serviceState !== 'open'">Отправить</button>
    </form>
  </div>
</template>
